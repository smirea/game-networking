import { DurableObject } from "cloudflare:workers";
export {
  DEFAULT_MAX_REPORT_BYTES,
  GAME_ID_PATTERN,
  createGameId,
  handleGameReport,
  isGameId,
  type GameReportHandlerOptions,
} from "../report-protocol.ts";
import {
  DEFAULT_ROOM,
  ID_PATTERN,
  KEEPALIVE,
  MAX_ROOM_INFO_LENGTH,
  PASS_HASH_PATTERN,
  SignalClose,
  type ClientMessage,
  type IceServer,
  type RoomListing,
  type ServerMessage,
} from "../signal-protocol.ts";

/**
 * What the Worker that mounts this needs: the `SignalHub` binding and, unless it runs open, `SIGNAL_SECRET`. A
 * Cloudflare TURN key is optional: without one, players connect directly or not at all.
 */
export type SignalEnv = {
  SIGNAL_HUB: DurableObjectNamespace<SignalHub>;
  SIGNAL_SECRET?: string;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
};

type Member = {
  role: "host" | "peer";
  room: string;
  id: string;
  at: number;
  pass: string | null;
  info: unknown;
};
type Attachment = Member | { role: "watch" };

/** How long the relay credentials handed to players work, and how long one set is handed out before a new one is made. */
const ICE_TTL_SECONDS = 24 * 60 * 60;
const ICE_REUSE_MS = 6 * 60 * 60 * 1000;
/**
 * A client pings every 30 seconds. A host silent for this long has gone without closing, as a laptop that went to
 * sleep does: its room is free to host again and leaves the room list.
 */
const GONE_MS = 150_000;

/**
 * Every room of one deployment. It only relays offers, answers, and ICE candidates between a room's host and the
 * peers that are connecting, and tells watchers which rooms are listed; game traffic never touches it. All state
 * lives in socket tags and attachments, so hibernation loses nothing and the object stores no rows.
 *
 * One object holds all rooms, not one each: this is for a group of friends, signaling is a handful of messages per
 * connection, and the room list is then a read of the open sockets.
 */
export class SignalHub extends DurableObject<SignalEnv> {
  constructor(ctx: DurableObjectState, env: SignalEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE.ping, KEEPALIVE.pong));
  }

  private ice: { at: number; servers: IceServer[] } | null = null;

  /**
   * Relay servers with short-lived credentials. Two players behind strict NATs or firewalls have no direct path,
   * and their traffic then goes through Cloudflare's TURN service. A failure here leaves players with direct
   * connections only, which is what they have without a key.
   */
  private async iceServers(): Promise<IceServer[]> {
    const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = this.env;
    if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return [];
    if (this.ice && Date.now() - this.ice.at < ICE_REUSE_MS) return this.ice.servers;
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TURN_KEY_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: ICE_TTL_SECONDS }),
        },
      );
      if (!response.ok) throw new Error(`TURN credentials: ${response.status}`);
      const { iceServers } = (await response.json()) as { iceServers: IceServer[] };
      this.ice = { at: Date.now(), servers: iceServers };
      return iceServers;
    } catch (error) {
      console.warn(error);
      return this.ice?.servers ?? [];
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") as Attachment["role"];
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];

    if (role === "watch") {
      this.ctx.acceptWebSocket(server, ["watch"]);
      server.serializeAttachment({ role } satisfies Attachment);
      send(server, { t: "rooms", rooms: this.rooms() });
      return new Response(null, { status: 101, webSocket: client });
    }

    const room = url.searchParams.get("room") ?? DEFAULT_ROOM;
    const id = url.searchParams.get("id")!;
    const pass = url.searchParams.get("pass") || null;
    // Fetched before anything below reads who is connected, so the rest runs without a pause in it.
    const servers = await this.iceServers();

    const closed = new Set<WebSocket>();
    const end = (ws: WebSocket, code: number, reason: string) => {
      closed.add(ws);
      ws.close(code, reason);
    };
    if (role === "host") {
      for (const other of this.ctx.getWebSockets(hostTag(room))) {
        if (other.readyState !== WebSocket.OPEN || member(other).id === id) continue;
        if (!this.alive(other)) end(other, SignalClose.gone, "gone");
        else if (url.searchParams.has("takeover")) {
          const otherPass = member(other).pass;
          if (otherPass !== null && (!pass || !(await secretMatches(pass, otherPass))))
            return rejectSocket(SignalClose.wrongPassword, "wrong password");
          end(other, SignalClose.replaced, "replaced");
        } else return rejectSocket(SignalClose.hostTaken, `${member(other).id} is already hosting`);
      }
    } else {
      const existingHost = this.host(room, closed);
      const hostPass = existingHost ? member(existingHost).pass : null;
      if (hostPass !== null && (!pass || !(await secretMatches(pass, hostPass))))
        return rejectSocket(SignalClose.wrongPassword, "wrong password");
    }
    // One tab per player, and the newest wins. A tab that joins the room its own player hosts would close the
    // host and with it the game, so there it is the newcomer that is turned away.
    for (const same of this.open(idTag(room, id))) {
      if (role === "peer" && member(same).role === "host")
        return rejectSocket(SignalClose.replaced, "this id hosts the room");
      end(same, SignalClose.replaced, "replaced");
    }

    this.ctx.acceptWebSocket(
      server,
      role === "host" ? ["host", hostTag(room), idTag(room, id)] : [peerTag(room), idTag(room, id)],
    );
    server.serializeAttachment({
      role,
      room,
      id,
      at: Date.now(),
      pass,
      info: null,
    } satisfies Attachment);
    send(server, { t: "ice", servers });

    if (role === "host") {
      send(server, { t: "ready" });
      for (const peer of this.open(peerTag(room))) {
        const peerPass = member(peer).pass;
        if (pass !== null && (!peerPass || !(await secretMatches(peerPass, pass))))
          end(peer, SignalClose.wrongPassword, "wrong password");
        else send(peer, { t: "host", id });
      }
    } else {
      const host = this.host(room, closed);
      send(server, { t: "host", id: host ? member(host).id : null });
    }
    if ([...closed].some((ws) => listed(ws))) this.announce(closed);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const from = attachment(ws);
    const msg = typeof message === "string" ? parseClientMessage(message) : null;
    if (!msg || from.role === "watch") return;
    if (msg.t === "signal") {
      const target = this.open(idTag(from.room, msg.to))[0];
      if (!target || member(target).role === from.role) return;
      send(target, { t: "signal", from: from.id, data: msg.data });
    } else if (from.role === "host") {
      ws.serializeAttachment({ ...from, info: msg.info } satisfies Attachment);
      this.announce();
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.left(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.left(ws);
  }

  private left(ws: WebSocket) {
    const from = attachment(ws);
    if (from.role !== "host") return;
    const gone = new Set([ws]);
    if (!this.host(from.room, gone))
      for (const peer of this.open(peerTag(from.room))) send(peer, { t: "host", id: null });
    if (from.info !== null) this.announce(gone);
  }

  private open(tag: string): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private alive(ws: WebSocket): boolean {
    const seen = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? member(ws).at;
    return Date.now() - seen < GONE_MS;
  }

  private host(room: string, except: Set<WebSocket>): WebSocket | undefined {
    return this.open(hostTag(room)).find((ws) => !except.has(ws) && this.alive(ws));
  }

  private rooms(except?: Set<WebSocket>): RoomListing[] {
    return this.open("host")
      .filter((ws) => !except?.has(ws) && listed(ws) && this.alive(ws))
      .map((ws) => {
        const { room, id, pass, info } = member(ws);
        return { room, host: id, locked: pass !== null, info };
      })
      .sort((a, b) => (a.room < b.room ? -1 : 1));
  }

  private announce(except?: Set<WebSocket>) {
    const watchers = this.open("watch");
    if (watchers.length === 0) return;
    const rooms = this.rooms(except);
    for (const watcher of watchers) send(watcher, { t: "rooms", rooms });
  }
}

/**
 * The Worker's side of signaling: checks the request and the secret, then hands the socket to the hub. Mount it on
 * the path the game gives its transport as `signalUrl`. A Worker without `SIGNAL_SECRET` fails every connection
 * unless it is mounted with `open`, where knowing a room's name is all it takes to join it.
 */
export async function handleSignal(
  request: Request,
  env: SignalEnv,
  options: { open?: boolean } = {},
): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response("Expected a WebSocket upgrade", { status: 426 });

  const { searchParams } = new URL(request.url);
  const role = searchParams.get("role");
  if (role !== "host" && role !== "peer" && role !== "watch")
    return new Response("Expected role=host|peer|watch", { status: 400 });
  if (
    role !== "watch" &&
    !(
      ID_PATTERN.test(searchParams.get("id") ?? "") &&
      ID_PATTERN.test(searchParams.get("room") ?? DEFAULT_ROOM)
    )
  )
    return new Response("Expected a valid id and room", { status: 400 });

  const pass = searchParams.get("pass");
  if (pass !== null && !PASS_HASH_PATTERN.test(pass))
    return new Response("Expected a valid pass digest", { status: 400 });

  if (!options.open) {
    if (!env.SIGNAL_SECRET)
      throw new Error("SIGNAL_SECRET is not configured: set it, or mount handleSignal with open");
    if (!(await secretMatches(searchParams.get("secret") ?? "", env.SIGNAL_SECRET)))
      return rejectSocket(SignalClose.unauthorized, "unauthorized");
  }
  return env.SIGNAL_HUB.getByName("hub").fetch(request);
}

/** Browsers hide HTTP status on a failed upgrade, so refusals complete the upgrade and close with a code they can read. */
function rejectSocket(code: number, reason: string): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

async function secretMatches(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

const hostTag = (room: string) => `host:${room}`;
const peerTag = (room: string) => `peer:${room}`;
const idTag = (room: string, id: string) => `id:${room}/${id}`;

function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

/** The attachment of a socket found by a host, peer or id tag, which no watcher carries. */
function member(ws: WebSocket): Member {
  return ws.deserializeAttachment() as Member;
}

function listed(ws: WebSocket): boolean {
  const from = attachment(ws);
  return from.role === "host" && from.info !== null;
}

function send(ws: WebSocket, msg: ServerMessage): void {
  ws.send(JSON.stringify(msg));
}

function parseClientMessage(text: string): ClientMessage | null {
  try {
    const raw = JSON.parse(text) as Partial<Record<"t" | "to" | "data" | "info", unknown>> | null;
    if (raw?.t === "signal" && typeof raw.to === "string" && ID_PATTERN.test(raw.to))
      return { t: "signal", to: raw.to, data: raw.data };
    if (raw?.t === "publish" && "info" in raw && text.length <= MAX_ROOM_INFO_LENGTH + 64)
      return { t: "publish", info: raw.info ?? null };
    return null;
  } catch {
    return null;
  }
}
