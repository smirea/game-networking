import { DurableObject } from "cloudflare:workers";
export {
  DEFAULT_MAX_REPORT_BYTES,
  GAME_ID_PATTERN,
  createGameId,
  handleGameReport,
  isGameId,
  type GameReportHandlerOptions,
} from "../report-protocol.ts";
import { KEEPALIVE, SignalClose, type IceServer } from "../signal-protocol.ts";
import { SignalRelay, signalRequest, type Attachment } from "../signal-relay.ts";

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

/** How long the relay credentials handed to players work, and how long one set is handed out before a new one is made. */
const ICE_TTL_SECONDS = 24 * 60 * 60;
const ICE_REUSE_MS = 6 * 60 * 60 * 1000;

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

  private readonly relay = new SignalRelay<WebSocket>({
    tagged: (tag) => this.ctx.getWebSockets(tag),
    accept: (ws, tags, attachment) => {
      this.ctx.acceptWebSocket(ws, tags);
      ws.serializeAttachment(attachment);
    },
    evict: (ws, code, reason) => ws.close(code, reason),
    read: (ws) => ws.deserializeAttachment() as Attachment,
    update: (ws, attachment) => ws.serializeAttachment(attachment),
    lastPing: (ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime(),
    sameDigest: (a, b) => {
      const encoder = new TextEncoder();
      return crypto.subtle.timingSafeEqual(encoder.encode(a), encoder.encode(b));
    },
  });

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
    const join = signalRequest(request);
    if (join instanceof Response) return join;
    // Complete the external fetch before reading membership so the room change is synchronous.
    const servers = join.role === "watch" ? [] : await this.iceServers();
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const refused = this.relay.join(server, join, servers);
    if (refused) return rejectSocket(refused.code, refused.reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string") this.relay.message(ws, message);
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.relay.left(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.relay.left(ws);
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
  const join = signalRequest(request);
  if (join instanceof Response) return join;
  if (!options.open) {
    const { searchParams } = new URL(request.url);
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
