import type { RoomListing } from "./signal-protocol.ts";
import {
  MAX_FRAME_BYTES,
  type Link,
  type LinkHandlers,
  type ListenHandlers,
  type Transport,
} from "./transport.ts";
import { NetError, type PeerId } from "./types.ts";

export type MemoryTransport = Transport & {
  /** Severs every link `id` is part of, as a network failure would. Both sides see `close`. */
  drop(id: PeerId): void;
  /** While congested, lossy sends from `id` report backpressure and drop. */
  setCongested(id: PeerId, congested: boolean): void;
};

type HostEntry = { id: PeerId; handlers: ListenHandlers; passHash: string | null; info: unknown };
type Room = { host: HostEntry | null; waiters: Set<() => void> };
type Pair = { ids: [PeerId, PeerId]; fail(): void };

/**
 * An in-process network: one instance stands in for the signaling Worker, its rooms and every WebRTC connection.
 * Delivery is asynchronous and ordered per direction, like a data channel.
 */
export function createMemoryTransport(): MemoryTransport {
  const rooms = new Map<string, Room>();
  const watchers = new Set<(rooms: RoomListing[]) => void>();
  const pairs = new Set<Pair>();
  const congested = new Set<PeerId>();

  const roomOf = (name: string) => {
    let room = rooms.get(name);
    if (!room) rooms.set(name, (room = { host: null, waiters: new Set() }));
    return room;
  };

  const listing = (): RoomListing[] =>
    [...rooms].flatMap(([room, { host }]) =>
      host && host.info !== null
        ? [
            {
              room,
              host: host.id,
              locked: host.passHash !== null,
              info: JSON.parse(JSON.stringify(host.info)),
            },
          ]
        : [],
    );
  const announce = () => {
    for (const watcher of watchers) queueMicrotask(() => watchers.has(watcher) && watcher(listing()));
  };

  const createPair = (hostId: PeerId, peerId: PeerId) => {
    const handlers: [LinkHandlers | null, LinkHandlers | null] = [null, null];
    /** Which side closed it, or `failed` when the network severed both. */
    let closed: 0 | 1 | "failed" | null = null;
    const deliverFrame = (to: 0 | 1, lane: "reliable" | "lossy", frame: Uint8Array) =>
      queueMicrotask(() => {
        if (closed !== to && closed !== "failed") handlers[to]?.frame(lane, frame);
      });
    const deliverClose = (to: 0 | 1) => queueMicrotask(() => handlers[to]?.close());
    const pair: Pair = {
      ids: [hostId, peerId],
      fail() {
        if (closed !== null) return;
        closed = "failed";
        pairs.delete(pair);
        deliverClose(0);
        deliverClose(1);
      },
    };
    pairs.add(pair);

    const end = (self: 0 | 1): Link => {
      const other = self === 0 ? 1 : 0;
      const selfId = pair.ids[self];
      const send = (lane: "reliable" | "lossy", frame: Uint8Array) => {
        if (frame.length > MAX_FRAME_BYTES)
          throw new RangeError(`Frame of ${frame.length} bytes exceeds ${MAX_FRAME_BYTES}`);
        deliverFrame(other, lane, frame.slice());
      };
      return {
        remoteId: pair.ids[other],
        sendReliable(frame) {
          if (closed === null) send("reliable", frame);
        },
        sendLossy(frame) {
          if (closed !== null || congested.has(selfId)) return false;
          send("lossy", frame);
          return true;
        },
        close() {
          if (closed !== null) return;
          closed = self;
          pairs.delete(pair);
          deliverClose(other);
        },
      };
    };
    return {
      hostEnd: end(0),
      peerEnd: end(1),
      attach(side: 0 | 1, h: LinkHandlers) {
        handlers[side] = h;
      },
    };
  };

  const waitForHost = (room: Room, signal: AbortSignal) =>
    new Promise<HostEntry>((resolve, reject) => {
      const check = () => {
        if (signal.aborted) return finish(() => reject(signal.reason));
        if (room.host) {
          const found = room.host;
          finish(() => resolve(found));
        }
      };
      const finish = (settle: () => void) => {
        room.waiters.delete(check);
        signal.removeEventListener("abort", check);
        settle();
      };
      room.waiters.add(check);
      signal.addEventListener("abort", check);
      check();
    });

  return {
    listen(name, selfId, handlers, options) {
      const room = roomOf(name);
      const sitting = room.host;
      const passHash = options?.passHash ?? null;
      if (sitting && sitting.id !== selfId && !options?.takeover) {
        const taken = new NetError("host-taken", `${sitting.id} is already hosting ${name}`);
        queueMicrotask(() => handlers.fail(taken));
        return { publish() {}, close() {} };
      }
      if (
        sitting &&
        sitting.id !== selfId &&
        options?.takeover &&
        sitting.passHash !== null &&
        sitting.passHash !== passHash
      ) {
        const wrong = new NetError("wrong-password", "Wrong password for this room");
        queueMicrotask(() => handlers.fail(wrong));
        return { publish() {}, close() {} };
      }
      if (sitting)
        queueMicrotask(() =>
          sitting.handlers.fail(new NetError("replaced", `${selfId} is hosting ${name} now`)),
        );
      const entry: HostEntry = { id: selfId, handlers, passHash, info: null };
      room.host = entry;
      queueMicrotask(() => {
        if (room.host === entry) handlers.status("connected");
      });
      for (const wake of room.waiters) wake();
      if (sitting && sitting.info !== null) announce();
      return {
        publish(info) {
          if (room.host !== entry) return;
          entry.info = info;
          announce();
        },
        close() {
          if (room.host !== entry) return;
          room.host = null;
          if (entry.info !== null) announce();
        },
      };
    },

    async connect(name, selfId, handlers, signal, options) {
      const room = roomOf(name);
      if (!room.host)
        queueMicrotask(() => {
          if (!room.host && !signal.aborted) handlers.noHost();
        });
      const target = await waitForHost(room, signal);
      if (target.passHash !== null && target.passHash !== (options?.passHash ?? null))
        throw new NetError("wrong-password", "Wrong password for this room");
      if (target.id === selfId)
        throw new NetError("replaced", `${selfId} is in ${name} as its host, from another tab`);
      const { hostEnd, peerEnd, attach } = createPair(target.id, selfId);
      attach(1, handlers);
      attach(0, target.handlers.link(hostEnd));
      return peerEnd;
    },

    watchRooms(handler) {
      watchers.add(handler);
      queueMicrotask(() => watchers.has(handler) && handler(listing()));
      return () => void watchers.delete(handler);
    },

    drop(id) {
      for (const pair of pairs) if (pair.ids.includes(id)) pair.fail();
    },

    setCongested(id, on) {
      if (on) congested.add(id);
      else congested.delete(id);
    },
  };
}
