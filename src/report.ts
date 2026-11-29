import { isGameId } from "./report-protocol.ts";

export type ReportStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type GameReport<Entry> = {
  id: string;
  entry: Entry;
};

export type ReportOutcome = "ok" | "reject" | "retry";

export type GameReporterOptions<Entry> = {
  /** Base URL for finished games. Each report is sent as `PUT <url>/<encodeURIComponent(id)>` with the entry as JSON. */
  url?: string;
  /** Custom delivery function instead of HTTP PUT. Returning void or `"ok"` clears it; `"reject"` drops it; `"retry"` or throwing retries it. */
  send?: (id: string, entry: Entry) => Promise<ReportOutcome | void>;
  /** Where unsent reports wait across reloads. Defaults to `globalThis.localStorage` when available; pass `null` for in-memory only. */
  storage?: ReportStorage | null;
  /** Storage key for the outbox. Default `"game-networking:reports"`. */
  storageKey?: string;
  /** First retry delay in ms (doubles on each failure up to `maxRetryMs`). Default 2000. */
  retryMs?: number;
  /** Maximum retry delay in ms. Default 60000. */
  maxRetryMs?: number;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Called once a report is accepted by the server. */
  onSent?: (id: string) => void;
  /** Called when a report fails delivery. `permanent` is true when it was rejected and dropped from the queue. */
  onError?: (id: string, error: unknown, permanent: boolean) => void;
};

export interface GameReporter<Entry> {
  /** Queue a finished game for delivery. Safe to call repeatedly with the same id across players and reloads. */
  report(id: string, entry: Entry): void;
  /**
   * Bind this reporter to a state extractor for passing as `report` to `joinRoom`, `createHost`, or `joinHost` (or
   * calling directly on every state update).
   */
  observe<State>(extract: (state: State) => GameReport<Entry> | null): (state: State) => void;
  /** Attempt to deliver every queued report now. */
  flush(): Promise<void>;
  /** Reports currently waiting in the outbox. */
  readonly pending: readonly GameReport<Entry>[];
  /** Stop background retry timers and browser `online` listeners. */
  close(): void;
}

const DEFAULT_STORAGE_KEY = "game-networking:reports";
const DEFAULT_RETRY_MS = 2_000;
const DEFAULT_MAX_RETRY_MS = 60_000;
const MAX_STORED = 64;
const MAX_KEEPALIVE_BYTES = 60_000;

type StoredOutbox<Entry> = {
  pending: GameReport<Entry>[];
  sent: string[];
};

/**
 * A persistent client-side outbox for reporting finished games. Each browser in a room queues the game under its
 * shared id before sending, retries across network drops and page reloads until the server accepts or permanently
 * rejects it, and skips ids it has already queued or delivered.
 */
export function createGameReporter<Entry>(options: GameReporterOptions<Entry>): GameReporter<Entry> {
  const hasUrl = options.url !== undefined;
  const hasSend = options.send !== undefined;
  if (hasUrl === hasSend) {
    throw new TypeError("Give createGameReporter either url or send, not both or neither");
  }
  if (hasUrl && (typeof options.url !== "string" || !options.url.trim())) {
    throw new TypeError("url must be a non-empty string");
  }
  if (hasSend && typeof options.send !== "function") {
    throw new TypeError("send must be a function");
  }

  const storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
  if (typeof storageKey !== "string" || !storageKey) {
    throw new TypeError("storageKey must be a non-empty string");
  }
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
  if (!Number.isFinite(retryMs) || retryMs <= 0) {
    throw new RangeError("retryMs must be a positive number");
  }
  if (!Number.isFinite(maxRetryMs) || maxRetryMs < retryMs) {
    throw new RangeError("maxRetryMs must be >= retryMs");
  }

  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const baseUrl = options.url?.replace(/\/+$/, "");
  const fetchFn = options.fetch ?? globalThis.fetch;

  const initial = loadOutbox<Entry>(storage, storageKey);
  const pending: GameReport<Entry>[] = initial.pending;
  const sent: string[] = initial.sent;
  const sentSet = new Set(sent);

  let closed = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let activeFlush: Promise<void> | null = null;
  let needsAnotherPass = false;

  const persist = () => {
    if (!storage) return;
    try {
      if (pending.length === 0 && sent.length === 0) storage.removeItem(storageKey);
      else storage.setItem(storageKey, JSON.stringify({ pending, sent }));
    } catch {
      // Private browsing or a full quota falls back to the in-memory queue for the life of the tab.
    }
  };

  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const deliver = async (
    id: string,
    entry: Entry,
  ): Promise<{ outcome: ReportOutcome; error?: unknown }> => {
    if (options.send) {
      try {
        const result = await options.send(id, entry);
        const outcome: ReportOutcome = result ?? "ok";
        return outcome === "ok"
          ? { outcome }
          : { outcome, error: new Error(`Game report ${id} returned ${outcome}`) };
      } catch (error) {
        return { outcome: "retry", error };
      }
    }

    const body = JSON.stringify(entry);
    const bodyBytes = new TextEncoder().encode(body).byteLength;
    const target = `${baseUrl}/${encodeURIComponent(id)}`;
    try {
      const response = await fetchFn(target, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
        ...(bodyBytes <= MAX_KEEPALIVE_BYTES ? { keepalive: true } : {}),
      });
      if (response.ok) return { outcome: "ok" };
      const retryable =
        response.status === 408 || response.status === 429 || response.status >= 500;
      return {
        outcome: retryable ? "retry" : "reject",
        error: new Error(`PUT ${target} failed with ${response.status}`),
      };
    } catch (error) {
      return { outcome: "retry", error };
    }
  };

  const runFlush = async () => {
    const attempted = new Set<string>();
    let retryableFailure = false;

    while (!closed) {
      const next = pending.find((item) => !attempted.has(item.id));
      if (!next) {
        if (!needsAnotherPass) break;
        needsAnotherPass = false;
        continue;
      }

      clearRetry();
      attempted.add(next.id);
      const result = await deliver(next.id, next.entry);
      const index = pending.findIndex((item) => item.id === next.id);
      if (index === -1) continue;

      if (result.outcome === "ok") {
        pending.splice(index, 1);
        if (!sentSet.has(next.id)) {
          sent.push(next.id);
          sentSet.add(next.id);
          while (sent.length > MAX_STORED) {
            const dropped = sent.shift();
            if (dropped !== undefined) sentSet.delete(dropped);
          }
        }
        persist();
        options.onSent?.(next.id);
      } else if (result.outcome === "reject") {
        pending.splice(index, 1);
        persist();
        options.onError?.(next.id, result.error, true);
      } else {
        retryableFailure = true;
        options.onError?.(next.id, result.error, false);
      }
    }

    if (pending.length === 0) {
      attempt = 0;
      clearRetry();
    } else if (retryableFailure && !closed) {
      const delay = Math.min(maxRetryMs, retryMs * 2 ** attempt);
      attempt += 1;
      clearRetry();
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void flush();
      }, delay);
    }
  };

  const flush = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (activeFlush) {
      needsAnotherPass = true;
      return activeFlush;
    }
    const run = runFlush().finally(() => {
      if (activeFlush === run) activeFlush = null;
      if (needsAnotherPass && !closed && pending.length > 0) {
        needsAnotherPass = false;
        void flush();
      }
    });
    activeFlush = run;
    return run;
  };

  const onOnline = () => {
    if (closed || pending.length === 0) return;
    attempt = 0;
    clearRetry();
    void flush();
  };

  const hasOnlineEvents =
    typeof globalThis.addEventListener === "function" &&
    typeof globalThis.removeEventListener === "function";
  if (hasOnlineEvents) globalThis.addEventListener("online", onOnline);

  if (pending.length > 0) {
    queueMicrotask(() => {
      if (!closed) void flush();
    });
  }

  const reporter: GameReporter<Entry> = {
    report(id, entry) {
      if (!isGameId(id)) {
        throw new TypeError(
          `Invalid game id ${JSON.stringify(id)}: use 1-64 of [A-Za-z0-9_-] with an optional :[A-Za-z0-9_.-]{1,64} suffix`,
        );
      }
      if (closed || sentSet.has(id) || pending.some((item) => item.id === id)) return;
      pending.push({ id, entry });
      while (pending.length > MAX_STORED) pending.shift();
      persist();
      attempt = 0;
      clearRetry();
      void flush();
    },
    observe<State>(extract: (state: State) => GameReport<Entry> | null) {
      return (state: State) => {
        const found = extract(state);
        if (found) reporter.report(found.id, found.entry);
      };
    },
    flush,
    get pending() {
      return pending.slice();
    },
    close() {
      if (closed) return;
      closed = true;
      clearRetry();
      if (hasOnlineEvents) globalThis.removeEventListener("online", onOnline);
    },
  };

  return reporter;
}

function defaultStorage(): ReportStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadOutbox<Entry>(storage: ReportStorage | null, key: string): StoredOutbox<Entry> {
  if (!storage) return { pending: [], sent: [] };
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { pending: [], sent: [] };
  }
  if (!raw) return { pending: [], sent: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredOutbox<Entry>> | null;
    const sent: string[] = Array.isArray(parsed?.sent)
      ? parsed.sent.filter((id): id is string => isGameId(id)).slice(-MAX_STORED)
      : [];
    const seen = new Set(sent);
    const pending: GameReport<Entry>[] = [];
    if (Array.isArray(parsed?.pending)) {
      for (const item of parsed.pending) {
        if (
          typeof item === "object" &&
          item !== null &&
          isGameId((item as Partial<GameReport<Entry>>).id) &&
          "entry" in item &&
          !seen.has((item as GameReport<Entry>).id)
        ) {
          const valid = item as GameReport<Entry>;
          seen.add(valid.id);
          pending.push({ id: valid.id, entry: valid.entry });
        }
      }
    }
    return { pending: pending.slice(-MAX_STORED), sent };
  } catch {
    return { pending: [], sent: [] };
  }
}
