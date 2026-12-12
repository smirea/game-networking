import { createHash, timingSafeEqual } from "node:crypto";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import { KEEPALIVE, SignalClose } from "./signal-protocol.ts";
import { SignalRelay, signalRequest, type Attachment, type SignalRequest } from "./signal-relay.ts";

export type BunSignalData = {
  join: SignalRequest | null;
  tags: string[];
  attachment?: Attachment;
  lastPing?: number;
};

type Socket = ServerWebSocket<BunSignalData>;
type Upgrade = { upgrade(request: Request, options: { data: BunSignalData }): boolean };
const digest = (secret: string) => createHash("sha256").update(secret).digest();

/** One process owns the room list. Keep a single instance for all requests to a game's signaling route. */
export function createBunSignal(options: { open: true } | { secret: string }) {
  const open = "open" in options && options.open === true;
  const secret = "secret" in options && options.secret ? digest(options.secret) : null;
  if (!open && !secret) throw new Error("A signaling secret or explicit open access is required");

  const sockets = new Set<Socket>();
  const relay = new SignalRelay<Socket>({
    tagged: (tag) => [...sockets].filter((ws) => ws.data.tags.includes(tag)),
    accept(ws, tags, attachment) {
      ws.data.tags = tags;
      ws.data.attachment = attachment;
      sockets.add(ws);
    },
    evict(ws, code, reason) {
      // Bun may call close synchronously. The replacement will announce the new host.
      sockets.delete(ws);
      ws.close(code, reason);
    },
    read(ws) {
      if (!ws.data.attachment) throw new Error("Missing signaling socket attachment");
      return ws.data.attachment;
    },
    update(ws, attachment) {
      ws.data.attachment = attachment;
    },
    lastPing: (ws) => ws.data.lastPing,
    sameDigest: (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b)),
  });

  const websocket: WebSocketHandler<BunSignalData> = {
    idleTimeout: 180,
    open(ws) {
      const { join } = ws.data;
      ws.data.join = null;
      if (!join) {
        ws.close(SignalClose.unauthorized, "unauthorized");
        return;
      }
      const refused = relay.join(ws, join, []);
      if (refused) ws.close(refused.code, refused.reason);
    },
    message(ws, message) {
      if (!sockets.has(ws) || typeof message !== "string") return;
      if (message === KEEPALIVE.ping) {
        ws.data.lastPing = Date.now();
        ws.send(KEEPALIVE.pong);
      } else {
        relay.message(ws, message);
      }
    },
    close(ws) {
      if (sockets.delete(ws)) relay.left(ws);
    },
  };

  return {
    websocket,
    fetch(request: Request, server: Upgrade): Response | undefined {
      const join = signalRequest(request);
      if (join instanceof Response) return join;
      const allowed = !secret || timingSafeEqual(secret, digest(new URL(request.url).searchParams.get("secret") ?? ""));
      if (!server.upgrade(request, { data: { join: allowed ? join : null, tags: [] } }))
        return new Response("Upgrade failed", { status: 426 });
      return undefined;
    },
  };
}
