import { ID_PATTERN } from "./signal-protocol.ts";

/**
 * A game id is either a standalone token (such as a UUID) or `<room>:<token>`. It is safe in a URL path segment and
 * stays short enough to index as a primary key.
 */
export const GAME_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}(?::[A-Za-z0-9_.-]{1,64})?$/;

export const DEFAULT_MAX_REPORT_BYTES = 16_384;

export function isGameId(value: unknown): value is string {
  return typeof value === "string" && GAME_ID_PATTERN.test(value);
}

/**
 * Creates a unique id for one game, to keep in the room's shared state from the moment the game starts so every
 * browser reports the same finished game under one idempotent id.
 */
export function createGameId(room?: string): string {
  if (room === undefined) return crypto.randomUUID();
  if (!ID_PATTERN.test(room))
    throw new TypeError(`Invalid room ${JSON.stringify(room)}: use 1-64 of [A-Za-z0-9_-]`);
  return `${room}:${crypto.randomUUID()}`;
}

export type GameReportHandlerOptions<Entry> = {
  /** Path prefix mounted for reports. Requests must be `PUT <prefix>/<id>`. Default `"/api/games"`. */
  prefix?: string;
  /** Maximum JSON request body size in bytes. Default 16384. */
  maxBytes?: number;
  /** Boundary validation for the submitted entry. Throw to reject with 400. */
  parse: (raw: unknown, id: string) => Entry;
  /**
   * Persists the finished game idempotently (for example `INSERT ... ON CONFLICT DO NOTHING` on `id`). Every browser
   * in the room may submit the same finished game, so a repeat must succeed without creating a duplicate.
   */
  save: (id: string, entry: Entry) => Promise<void> | void;
};

/**
 * Handles `PUT <prefix>/<id>` requests from `createGameReporter`. Returns `null` when the request is not for this
 * route so the caller can pass it to other handlers.
 */
export async function handleGameReport<Entry>(
  request: Request,
  options: GameReportHandlerOptions<Entry>,
): Promise<Response | null> {
  const prefix = (options.prefix ?? "/api/games").replace(/\/+$/, "");
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_REPORT_BYTES;
  const { pathname } = new URL(request.url);
  if (request.method !== "PUT" || !pathname.startsWith(`${prefix}/`)) return null;

  const rawSegment = pathname.slice(prefix.length + 1);
  if (!rawSegment || rawSegment.includes("/")) {
    return Response.json({ error: "Invalid game id" }, { status: 400 });
  }

  let id: string;
  try {
    id = decodeURIComponent(rawSegment);
  } catch {
    return Response.json({ error: "Invalid game id" }, { status: 400 });
  }
  if (!isGameId(id)) {
    return Response.json({ error: "Invalid game id" }, { status: 400 });
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return Response.json({ error: "Game report too large" }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  let entry: Entry;
  try {
    entry = options.parse(body, id);
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "Invalid game";
    return Response.json({ error: message }, { status: 400 });
  }

  await options.save(id, entry);
  return Response.json({ ok: true, id });
}
