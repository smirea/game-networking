/**
 * Wire contract between the WebRTC transport and the signaling Worker. Pure types and constants, because the Worker
 * type-checks this file without the DOM lib.
 */

/** Peer ids and room names. */
export const ID_PATTERN = /^[\w-]{1,64}$/;

/** Room password SHA-256 hex digest carried in signaling URLs. */
export const PASS_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** The room of a game that never names one. */
export const DEFAULT_ROOM = "main";

/** How long the JSON of what a host publishes about its room may be. A socket attachment holds 16 KiB. */
export const MAX_ROOM_INFO_LENGTH = 2048;

/** `watch` is a browser showing the room list. It takes part in no room. */
export type SignalRole = "host" | "peer" | "watch";

/** `gone` closes a host that stopped answering once someone else wants its room. Only the others end a session. */
export const SignalClose = {
  replaced: 4000,
  unauthorized: 4001,
  gone: 4002,
  wrongPassword: 4003,
  hostTaken: 4009,
} as const;

/** The only frame the Worker answers without waking the Durable Object. */
export const KEEPALIVE = { ping: "ping", pong: "pong" } as const;

/** A room whose host published something about it. `info` is whatever the game put there. */
export type RoomListing = { room: string; host: string; locked: boolean; info: unknown };

export type ClientMessage =
  | { t: "signal"; to: string; data: unknown }
  /** From a host: what the room list shows for its room, or null to take the room off the list. */
  | { t: "publish"; info: unknown };

/** An `RTCIceServer`, spelled out because the Worker has no DOM types. */
export type IceServer = { urls: string | string[]; username?: string; credential?: string };

export type ServerMessage =
  /** Sent first, before anything that starts a connection: relays for players whom no direct path reaches. */
  | { t: "ice"; servers: IceServer[] }
  | { t: "ready" }
  /** To a peer: who hosts its room, or null while nobody does. */
  | { t: "host"; id: string | null }
  | { t: "signal"; from: string; data: unknown }
  /** To a watcher: every listed room, on connecting and after each change. */
  | { t: "rooms"; rooms: RoomListing[] };
