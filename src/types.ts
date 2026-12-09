import { DEFAULT_ROOM, ID_PATTERN } from "./signal-protocol.ts";
import type { Transport } from "./transport.ts";

export type PeerId = string & { readonly __brand: "PeerId" };

export function peerId(value: string): PeerId {
  if (!ID_PATTERN.test(value))
    throw new TypeError(`Invalid peer id ${JSON.stringify(value)}: use 1-64 of [A-Za-z0-9_-]`);
  return value as PeerId;
}

export function createPeerId(): PeerId {
  return peerId(crypto.randomUUID());
}

/** Capital letters, without the two that are mistaken for digits. */
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

/**
 * A random room name short enough to say out loud. Nothing reserves it: a host that finds the room taken
 * (`host-taken`) makes another.
 */
export function createRoomCode(length = 4, alphabet = ROOM_CODE_ALPHABET): string {
  if (!Number.isInteger(length) || length < 1 || length > 64)
    throw new RangeError("A room code has 1-64 characters");
  if (alphabet.length < 2 || !ID_PATTERN.test(alphabet))
    throw new TypeError("A room code alphabet is 2-64 of [A-Za-z0-9_-]");
  // The largest multiple of the alphabet's size that fits a byte: bytes above it would favour the first letters.
  const fair = 256 - (256 % alphabet.length);
  let code = "";
  while (code.length < length)
    for (const byte of crypto.getRandomValues(new Uint8Array(length)))
      if (byte < fair && code.length < length) code += alphabet[byte % alphabet.length];
  return code;
}

export function roomName(value: string = DEFAULT_ROOM): string {
  if (!ID_PATTERN.test(value))
    throw new TypeError(`Invalid room ${JSON.stringify(value)}: use 1-64 of [A-Za-z0-9_-]`);
  return value;
}

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "closed";

export type PeerInfo = { id: PeerId; name: string; connected: boolean };

/**
 * Fatal codes end the session: `unauthorized` (wrong secret), `host-taken` (another client hosts the room),
 * `replaced` (the same selfId connected from a newer tab, or another client took the room over) and `removed` (the
 * host took this player out of the room; the message is the host's reason). The rest report something dropped and
 * the session carries on: `no-host` is a peer finding nobody hosting its room, which it goes on waiting for.
 */
export type NetErrorCode =
  | "unauthorized"
  | "wrong-password"
  | "host-taken"
  | "replaced"
  | "removed"
  | "no-host"
  | "invalid-message"
  | "invalid-presence"
  | "invalid-state"
  | "protocol";

const FATAL: ReadonlySet<NetErrorCode> = new Set([
  "unauthorized",
  "wrong-password",
  "host-taken",
  "replaced",
  "removed",
]);

export class NetError extends Error {
  override readonly name = "NetError";
  readonly code: NetErrorCode;

  constructor(code: NetErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }

  get fatal(): boolean {
    return FATAL.has(this.code);
  }
}

export type SessionEvents<Msg, Presence, State> = {
  message: (msg: Msg, from: PeerId) => void;
  presence: (presence: Presence, from: PeerId) => void;
  /** Full roster, host included, same list on every client. */
  peers: (peers: PeerInfo[]) => void;
  /**
   * On a peer: the host's state, or this player's view of it, each time it changes. On a host it fires only in a
   * room that elects its host, when a player joins holding a newer state than the host's and the room takes theirs.
   */
  state: (state: State) => void;
  status: (status: ConnectionStatus) => void;
  error: (error: NetError) => void;
};

/** `State` is what this client holds: on a peer, the view of the state the host sends it. */
export interface Session<Msg, Presence, State = unknown> {
  readonly role: "host" | "peer";
  readonly selfId: PeerId;
  readonly room: string;
  readonly status: ConnectionStatus;
  readonly peers: PeerInfo[];
  /** On the host, the state last set. On a peer, the last one received, frozen. Undefined before the first. */
  readonly state: State | undefined;
  /** How many changes `state` has been through, counted across every host the room has had. 0 with no state. */
  readonly version: number;
  /**
   * Host: broadcast, send to one peer, or broadcast to everyone but one (a relay of what that peer sent). Peer: always
   * goes to the host; `to` is rejected. Returns false when there was no link to send on and the message was dropped,
   * so gate game actions on `status === 'connected'`.
   */
  send(msg: Msg, to?: PeerId | { except: PeerId }): boolean;
  /** Lossy. Coalesced to the latest value and rate limited. The host relays it to the other peers. */
  sendPresence(presence: Presence): void;
  /** Updates this player's display name across the room roster. */
  setName(name: string): void;
  on<E extends keyof SessionEvents<Msg, Presence, State>>(
    event: E,
    handler: SessionEvents<Msg, Presence, State>[E],
  ): () => void;
  close(): void;
}

export interface HostSession<Msg, Presence, State = unknown> extends Session<Msg, Presence, State> {
  readonly role: "host";
  /**
   * The state every peer mirrors. A peer is sent the whole of it when it connects and what changed after that, in
   * order with the messages sent around it. `state` is plain JSON and is never changed after it is given here: pass a
   * new value that shares what did not change, as an immer or a reducer state does.
   */
  setState(state: State): void;
  /**
   * Takes a player out of the room: its session ends with a `removed` error carrying `reason`, and it leaves the
   * roster. Also how the host forgets a player who is gone. Nothing stops the player joining again.
   */
  remove(peer: PeerId, reason?: string): void;
  /** What the room list shows for this room: any JSON up to 2048 characters, or null to take it off the list. */
  publish(info: unknown): void;
}

export type RoomEvents<Msg, Presence, State> = SessionEvents<Msg, Presence, State> & {
  /** This client started hosting the room, or stopped because another client hosts it now. */
  role: (role: "host" | "peer") => void;
};

/**
 * A session in a room that elects its host: this client hosts it or follows whoever does, and `role` says which. The
 * host's methods throw while it is a peer.
 */
export interface RoomSession<Msg, Presence, State = unknown> extends Omit<
  HostSession<Msg, Presence, State>,
  "role" | "on"
> {
  readonly role: "host" | "peer";
  // Two signatures, not one over `RoomEvents`, so that this is still a `Session` to whatever takes one.
  /** Updates this player's display name across the room roster. */
  setName(name: string): void;
  on<E extends keyof SessionEvents<Msg, Presence, State>>(
    event: E,
    handler: SessionEvents<Msg, Presence, State>[E],
  ): () => void;
  on(event: "role", handler: RoomEvents<Msg, Presence, State>["role"]): () => void;
}

export type SessionOptions<Msg, Presence> = {
  /** Stable across reloads; the caller persists it. */
  selfId: PeerId;
  name: string;
  transport: Transport;
  /** 1-64 of [A-Za-z0-9_-]. A game with one table leaves it out. */
  room?: string;
  /** Optional per-room password. Left empty or omitted for an open room. */
  password?: string;
  /** Boundary validation. Throws on bad input. */
  parseMsg: (raw: unknown) => Msg;
  parsePresence: (raw: unknown) => Presence;
  /** Default 30. */
  presenceHz?: number;
};

export type HostOptions<Msg, Presence, State, View> = SessionOptions<Msg, Presence> & {
  /**
   * What one player may know of the state, when that is not all of it. Called for each peer on every change, so
   * return the same object for a part that did not change. Without it every peer mirrors the whole state.
   */
  view?: (state: State, peer: PeerId) => View;
  /** Host the room even when another client is hosting it, such as a host that vanished without closing. */
  takeover?: boolean;
  /**
   * Called with every state this client holds (set as host, adopted from a peer, or resumed). Pair with
   * `reporter.observe(...)` so every browser reports a finished game through its persistent outbox.
   */
  report?: (state: State) => void;
};

export type PeerOptions<Msg, Presence, State> = SessionOptions<Msg, Presence> & {
  /** Boundary validation of a whole state from the host. Throws on bad input. Changes after it are not checked. */
  parseState?: (raw: unknown) => State;
  /**
   * Called with every state this client holds (received from the host or resumed). Pair with `reporter.observe(...)`
   * so every browser reports a finished game through its persistent outbox.
   */
  report?: (state: State) => void;
};

export type RoomOptions<Msg, Presence, State> = PeerOptions<Msg, Presence, State> & {
  /**
   * Host the room when nobody does on arrival, which is how a room starts. Default true. With false this client
   * waits for a host as `joinHost` does, and stands for election only once it has been in the room: for joining by
   * a code someone typed, where a wrong code must not start a room.
   */
  create?: boolean;
  /**
   * A state this client kept from before, with the `version` it had: what a game stored as its state changed and
   * read back after a reload. It hosts from it if it comes to host, and offers it to a host that holds an older one.
   */
  resume?: { state: State; version: number };
};
