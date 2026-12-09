import type { RoomListing } from "./signal-protocol.ts";
import type { NetError, PeerId } from "./types.ts";

/**
 * The largest frame a transport must carry. 16 KiB is the size every browser pair exchanges over SCTP without
 * fragmentation trouble; the session chunks anything bigger.
 */
export const MAX_FRAME_BYTES = 16 * 1024;

export type Lane = "reliable" | "lossy";

export type LinkHandlers = {
  frame: (lane: Lane, frame: Uint8Array) => void;
  /** The remote side went away. Not called for a local `close()`. */
  close: () => void;
};

/** One host-to-peer connection with an ordered reliable lane and an unordered lossy lane. */
export interface Link {
  readonly remoteId: PeerId;
  sendReliable(frame: Uint8Array): void;
  /** Returns false and drops the frame when the lane is backed up or closed. */
  sendLossy(frame: Uint8Array): boolean;
  close(): void;
}

export type ListenHandlers = {
  /** A peer finished connecting. Return the handlers for its frames. */
  link: (link: Link) => LinkHandlers;
  status: (status: "connected" | "reconnecting") => void;
  fail: (error: NetError) => void;
};

export type ListenOptions = {
  /** Host the room even when another client is hosting it. That client's session ends as `replaced`. */
  takeover?: boolean;
  /** Room-scoped SHA-256 password hash required from peers joining this room. */
  passHash?: string;
};

export type ConnectOptions = {
  /** Room-scoped SHA-256 password hash for joining a password-protected room. */
  passHash?: string;
};

export type Listener = {
  /** What the room list shows for this room, or null to take it off the list. */
  publish(info: unknown): void;
  close(): void;
};

export type ConnectHandlers = LinkHandlers & {
  /** The room has no host right now. The attempt goes on waiting for one. */
  noHost: () => void;
};

/** A network of rooms. A room has one host, and every other player in it holds a link to that host. */
export interface Transport {
  listen(
    room: string,
    selfId: PeerId,
    handlers: ListenHandlers,
    options?: ListenOptions,
  ): Listener;
  /**
   * Resolves once both lanes are open, however long the room waits for a host. Rejects with a fatal NetError, or
   * anything else to mean "retry", which is also how a connection that will not open in reasonable time ends.
   */
  connect(
    room: string,
    selfId: PeerId,
    handlers: ConnectHandlers,
    signal: AbortSignal,
    options?: ConnectOptions,
  ): Promise<Link>;
  /** Calls `handler` with every listed room, now and after each change, until the function it returns is called. */
  watchRooms(handler: (rooms: RoomListing[]) => void): () => void;
}
