import {
  DEFAULT_ROOM,
  ID_PATTERN,
  MAX_ROOM_INFO_LENGTH,
  PASS_HASH_PATTERN,
  SignalClose,
  type ClientMessage,
  type IceServer,
  type RoomListing,
  type ServerMessage,
} from "./signal-protocol.ts";

type Member = {
  role: "host" | "peer";
  room: string;
  id: string;
  at: number;
  pass: string | null;
  info: unknown;
};
export type Attachment = Member | { role: "watch" };

export type SignalRequest = { role: "watch" } | (Pick<Member, "role" | "room" | "id" | "pass"> & { takeover: boolean });
type Refusal = { code: number; reason: string };

export function signalRequest(request: Request): SignalRequest | Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response("Expected a WebSocket upgrade", { status: 426 });

  const { searchParams } = new URL(request.url);
  const role = searchParams.get("role");
  if (role !== "host" && role !== "peer" && role !== "watch")
    return new Response("Expected role=host|peer|watch", { status: 400 });
  const id = searchParams.get("id") ?? "";
  const room = searchParams.get("room") ?? DEFAULT_ROOM;
  if (role !== "watch" && (!ID_PATTERN.test(id) || !ID_PATTERN.test(room)))
    return new Response("Expected a valid id and room", { status: 400 });

  const pass = searchParams.get("pass");
  if (pass !== null && !PASS_HASH_PATTERN.test(pass))
    return new Response("Expected a valid pass digest", { status: 400 });

  if (role === "watch") return { role };
  return { role, id, room, pass, takeover: searchParams.has("takeover") };
}

/**
 * A client pings every 30 seconds. A host silent for this long has gone without closing, as a laptop that went to
 * sleep does: its room is free to host again and leaves the room list.
 */
const GONE_MS = 150_000;

const hostTag = (room: string) => `host:${room}`;
const peerTag = (room: string) => `peer:${room}`;
const idTag = (room: string, id: string) => `id:${room}/${id}`;

type Socket = {
  readyState: number;
  send(message: string): unknown;
};

/** Workers rehydrate from socket tags and attachments. A Bun process holds the same state in memory. */
type Sockets<S> = {
  tagged(tag: string): S[];
  accept(ws: S, tags: string[], attachment: Attachment): void;
  evict(ws: S, code: number, reason: string): void;
  read(ws: S): Attachment;
  update(ws: S, attachment: Attachment): void;
  lastPing(ws: S): number | undefined;
  sameDigest(a: string, b: string): boolean;
};

export class SignalRelay<S extends Socket> {
  constructor(private readonly sockets: Sockets<S>) {}

  private member(ws: S): Member {
    const attachment = this.sockets.read(ws);
    if (attachment.role === "watch") throw new Error("A room member cannot be a watcher");
    return attachment;
  }

  private listed(ws: S): boolean {
    const from = this.sockets.read(ws);
    return from.role === "host" && from.info !== null;
  }

  join(server: S, request: SignalRequest, servers: IceServer[]): Refusal | null {
    if (request.role === "watch") {
      this.sockets.accept(server, ["watch"], { role: "watch" });
      send(server, { t: "rooms", rooms: this.rooms() });
      return null;
    }

    const { role, id, room, pass, takeover } = request;
    const closed = new Set<S>();
    const end = (ws: S, code: number, reason: string) => {
      closed.add(ws);
      this.sockets.evict(ws, code, reason);
    };
    if (role === "host") {
      for (const other of this.open(hostTag(room))) {
        if (this.member(other).id === id) continue;
        if (!this.alive(other)) end(other, SignalClose.gone, "gone");
        else if (takeover) {
          const otherPass = this.member(other).pass;
          if (otherPass !== null && (!pass || !this.sockets.sameDigest(pass, otherPass)))
            return { code: SignalClose.wrongPassword, reason: "wrong password" };
          end(other, SignalClose.replaced, "replaced");
        } else return { code: SignalClose.hostTaken, reason: `${this.member(other).id} is already hosting` };
      }
    } else {
      const existingHost = this.host(room, closed);
      const hostPass = existingHost ? this.member(existingHost).pass : null;
      if (hostPass !== null && (!pass || !this.sockets.sameDigest(pass, hostPass)))
        return { code: SignalClose.wrongPassword, reason: "wrong password" };
    }
    // One tab per player, and the newest wins. A tab that joins the room its own player hosts would close the
    // host and with it the game, so there it is the newcomer that is turned away.
    for (const same of this.open(idTag(room, id))) {
      if (role === "peer" && this.member(same).role === "host")
        return { code: SignalClose.replaced, reason: "this id hosts the room" };
      end(same, SignalClose.replaced, "replaced");
    }

    this.sockets.accept(
      server,
      role === "host" ? ["host", hostTag(room), idTag(room, id)] : [peerTag(room), idTag(room, id)],
      { role, room, id, at: Date.now(), pass, info: null },
    );
    send(server, { t: "ice", servers });

    if (role === "host") {
      send(server, { t: "ready" });
      for (const peer of this.open(peerTag(room))) {
        const peerPass = this.member(peer).pass;
        if (pass !== null && (!peerPass || !this.sockets.sameDigest(peerPass, pass)))
          end(peer, SignalClose.wrongPassword, "wrong password");
        else send(peer, { t: "host", id });
      }
    } else {
      const host = this.host(room, closed);
      send(server, { t: "host", id: host ? this.member(host).id : null });
    }
    if ([...closed].some((ws) => this.listed(ws))) this.announce(closed);
    return null;
  }

  message(ws: S, message: string): void {
    const from = this.sockets.read(ws);
    const msg = parseClientMessage(message);
    if (!msg || from.role === "watch") return;
    if (msg.t === "signal") {
      const target = this.open(idTag(from.room, msg.to))[0];
      if (!target || this.member(target).role === from.role) return;
      send(target, { t: "signal", from: from.id, data: msg.data });
    } else if (from.role === "host") {
      this.sockets.update(ws, { ...from, info: msg.info });
      this.announce();
    }
  }

  left(ws: S): void {
    const from = this.sockets.read(ws);
    if (from.role !== "host") return;
    const gone = new Set([ws]);
    if (!this.host(from.room, gone))
      for (const peer of this.open(peerTag(from.room))) send(peer, { t: "host", id: null });
    if (from.info !== null) this.announce(gone);
  }

  private open(tag: string): S[] {
    return this.sockets.tagged(tag).filter((ws) => ws.readyState === 1);
  }

  private alive(ws: S): boolean {
    const seen = this.sockets.lastPing(ws) ?? this.member(ws).at;
    return Date.now() - seen < GONE_MS;
  }

  private host(room: string, except: Set<S>): S | undefined {
    return this.open(hostTag(room)).find((ws) => !except.has(ws) && this.alive(ws));
  }

  private rooms(except?: Set<S>): RoomListing[] {
    return this.open("host")
      .filter((ws) => !except?.has(ws) && this.listed(ws) && this.alive(ws))
      .map((ws) => {
        const { room, id, pass, info } = this.member(ws);
        return { room, host: id, locked: pass !== null, info };
      })
      .sort((a, b) => (a.room < b.room ? -1 : 1));
  }

  private announce(except?: Set<S>) {
    const watchers = this.open("watch");
    if (watchers.length === 0) return;
    const rooms = this.rooms(except);
    for (const watcher of watchers) send(watcher, { t: "rooms", rooms });
  }
}

function send(ws: Socket, msg: ServerMessage): void {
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
