import { afterEach, describe, expect, test } from "bun:test";
import {
  createGameId,
  createGameReporter,
  createMemoryTransport,
  handleGameReport,
  isGameId,
  joinRoom,
  peerId,
  type GameReporter,
  type ReportStorage,
} from "./index.ts";

function memoryStorage(): ReportStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const open: { close(): void }[] = [];
afterEach(() => {
  for (const item of open.splice(0)) item.close();
});

function track<T extends { close(): void }>(item: T): T {
  open.push(item);
  return item;
}

async function settle() {
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
}

type Entry = { roomCode: string; score: number };

function parseEntry(raw: unknown, id: string): Entry {
  const value = raw as Partial<Entry> | null;
  if (
    typeof value !== "object" ||
    value === null ||
    typeof value.roomCode !== "string" ||
    typeof value.score !== "number" ||
    !id.startsWith(`${value.roomCode}:`)
  ) {
    throw new Error("Invalid game");
  }
  return { roomCode: value.roomCode, score: value.score };
}

describe("game ids and reporting", () => {
  test("createGameId scopes to a room when given one and always passes isGameId", () => {
    const plain = createGameId();
    const scoped = createGameId("KQXM");
    expect(isGameId(plain)).toBe(true);
    expect(isGameId(scoped)).toBe(true);
    expect(scoped.startsWith("KQXM:")).toBe(true);
    expect(() => createGameId("bad room")).toThrow(TypeError);
    expect(isGameId("bad/id")).toBe(false);
    expect(isGameId("")).toBe(false);
  });

  test("a finished game is persisted before sending and removed from pending once accepted", async () => {
    const storage = memoryStorage();
    let resolveFetch!: (response: Response) => void;
    const requests: { url: string; method: string; body: string }[] = [];

    const reporter = track(
      createGameReporter<Entry>({
        url: "/api/games",
        storage,
        retryMs: 60_000,
        fetch: async (input, init) => {
          requests.push({
            url: input,
            method: init?.method ?? "GET",
            body: String(init?.body ?? ""),
          });
          return new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        },
      }),
    );

    const id = createGameId("KQXM");
    reporter.report(id, { roomCode: "KQXM", score: 25 });

    // Stored synchronously before the HTTP request finishes, so a tab close cannot lose it.
    expect(reporter.pending).toEqual([{ id, entry: { roomCode: "KQXM", score: 25 } }]);
    expect(storage.data.size).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("PUT");
    expect(requests[0]?.url).toBe(`/api/games/${encodeURIComponent(id)}`);

    resolveFetch(Response.json({ ok: true, id }));
    await reporter.flush();

    expect(reporter.pending).toEqual([]);
  });

  test("reporting the same game id twice or across reloads delivers only once", async () => {
    const storage = memoryStorage();
    const sentIds: string[] = [];

    const first = track(
      createGameReporter<Entry>({
        storage,
        retryMs: 60_000,
        send: async (id) => {
          sentIds.push(id);
        },
      }),
    );

    const id = createGameId("KQXM");
    first.report(id, { roomCode: "KQXM", score: 21 });
    first.report(id, { roomCode: "KQXM", score: 21 });
    await first.flush();
    first.close();

    // A reloaded browser reading the same storage remembers that this id was already delivered.
    const reloaded = track(
      createGameReporter<Entry>({
        storage,
        retryMs: 60_000,
        send: async (nextId) => {
          sentIds.push(nextId);
        },
      }),
    );
    reloaded.report(id, { roomCode: "KQXM", score: 21 });
    await reloaded.flush();

    expect(sentIds).toEqual([id]);
  });

  test("a transient failure keeps the report queued across reloads and delivers it once the server recovers", async () => {
    const storage = memoryStorage();
    let online = false;
    const saved = new Map<string, Entry>();
    const errors: boolean[] = [];

    const fakeFetch = async (input: string, init?: RequestInit) => {
      if (!online) return new Response("unavailable", { status: 503 });
      const request = new Request(new URL(input, "https://game.example.com"), init);
      return (
        (await handleGameReport(request, {
          parse: parseEntry,
          save: (id, entry) => {
            if (!saved.has(id)) saved.set(id, entry);
          },
        })) ?? new Response("Not found", { status: 404 })
      );
    };

    const first = track(
      createGameReporter<Entry>({
        url: "/api/games",
        storage,
        retryMs: 60_000,
        fetch: fakeFetch,
        onError: (_id, _err, permanent) => errors.push(permanent),
      }),
    );

    const id = createGameId("KQXM");
    first.report(id, { roomCode: "KQXM", score: 24 });
    await first.flush();

    expect(saved.size).toBe(0);
    expect(first.pending).toHaveLength(1);
    expect(errors).toEqual([false]);
    first.close();

    // Later session comes back online: the new reporter flushes the persisted outbox automatically.
    online = true;
    const next = track(
      createGameReporter<Entry>({
        url: "/api/games",
        storage,
        retryMs: 60_000,
        fetch: fakeFetch,
      }),
    );
    await settle();

    expect(next.pending).toEqual([]);
    expect(saved.get(id)).toEqual({ roomCode: "KQXM", score: 24 });
  });

  test("a permanent 4xx rejection drops the report instead of retrying forever", async () => {
    const storage = memoryStorage();
    const errors: boolean[] = [];

    const reporter = track(
      createGameReporter<Entry>({
        url: "/api/games",
        storage,
        retryMs: 60_000,
        fetch: async () => Response.json({ error: "Invalid game" }, { status: 400 }),
        onError: (_id, _err, permanent) => errors.push(permanent),
      }),
    );

    reporter.report(createGameId("KQXM"), { roomCode: "KQXM", score: 0 });
    await reporter.flush();

    expect(reporter.pending).toEqual([]);
    expect(errors).toEqual([true]);
  });

  test("handleGameReport validates ids, sizes, and payloads and ignores unrelated routes", async () => {
    const saved = new Map<string, Entry>();
    const options = {
      maxBytes: 64,
      parse: parseEntry,
      save: (id: string, entry: Entry) => {
        if (!saved.has(id)) saved.set(id, entry);
      },
    };

    const ignored = await handleGameReport(new Request("https://game.example.com/api/history"), options);
    expect(ignored).toBeNull();

    const badId = await handleGameReport(
      new Request("https://game.example.com/api/games/bad%20id", { method: "PUT", body: "{}" }),
      options,
    );
    expect(badId?.status).toBe(400);

    const id = createGameId("KQXM");
    const tooLarge = await handleGameReport(
      new Request(`https://game.example.com/api/games/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ roomCode: "KQXM", score: 1, pad: "x".repeat(100) }),
      }),
      options,
    );
    expect(tooLarge?.status).toBe(413);

    const invalid = await handleGameReport(
      new Request(`https://game.example.com/api/games/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ roomCode: "WXYZ", score: 1 }),
      }),
      options,
    );
    expect(invalid?.status).toBe(400);

    const ok = await handleGameReport(
      new Request(`https://game.example.com/api/games/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ roomCode: "KQXM", score: 25 }),
      }),
      options,
    );
    expect(ok?.status).toBe(200);
    expect(saved.get(id)).toEqual({ roomCode: "KQXM", score: 25 });
  });

  test("every browser in an elected room reports a finished game under its shared id and the server keeps one copy", async () => {
    type RoomState = { gameId: string; over: boolean; score: number };
    const net = createMemoryTransport();
    const saved = new Map<string, Entry>();
    let putCount = 0;

    const fakeFetch = async (input: string, init?: RequestInit) => {
      putCount += 1;
      const request = new Request(new URL(input, "https://game.example.com"), init);
      return (
        (await handleGameReport(request, {
          parse: parseEntry,
          save: (id, entry) => {
            if (!saved.has(id)) saved.set(id, entry);
          },
        })) ?? new Response("Not found", { status: 404 })
      );
    };

    const makePlayer = (id: string) => {
      const reporter: GameReporter<Entry> = track(
        createGameReporter<Entry>({
          url: "/api/games",
          storage: memoryStorage(),
          retryMs: 60_000,
          fetch: fakeFetch,
        }),
      );
      const session = track(
        joinRoom<null, null, RoomState>({
          selfId: peerId(id),
          name: id,
          room: "KQXM",
          transport: net,
          parseMsg: () => null,
          parsePresence: () => null,
          report: reporter.observe((state) =>
            state.over ? { id: state.gameId, entry: { roomCode: "KQXM", score: state.score } } : null,
          ),
        }),
      );
      return { reporter, session };
    };

    const alice = makePlayer("alice");
    await settle();
    const bob = makePlayer("bob");
    const carol = makePlayer("carol");
    await settle();

    const gameId = createGameId("KQXM");
    alice.session.setState({ gameId, over: false, score: 10 });
    await settle();
    expect(putCount).toBe(0);

    alice.session.setState({ gameId, over: true, score: 25 });
    await settle();

    // Every player in the room reported the finished game, and the server kept exactly one copy.
    expect(putCount).toBe(3);
    expect([...saved.entries()]).toEqual([[gameId, { roomCode: "KQXM", score: 25 }]]);
    for (const player of [alice, bob, carol]) expect(player.reporter.pending).toEqual([]);
  });
});
