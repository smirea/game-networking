import { hostSession, peerSession } from "./session.ts";
import {
  NetError,
  type ConnectionStatus,
  type HostSession,
  type PeerInfo,
  type RoomEvents,
  type RoomOptions,
  type RoomSession,
  type Session,
} from "./types.ts";

/** How much longer each player further down the roster waits before hosting a room that has no host. */
const ELECTION_STEP_MS = 3_000;

/**
 * A session in a room that elects its host. Everyone joins as a peer. A client that learns the room has no host
 * claims it, sooner the higher it stood in the last roster, and the signaling Worker lets exactly one claim win: the
 * others find the winner hosting and follow it. The new host carries on from the state it held as a peer, and takes
 * a newer one from any player who holds it, so every player holds the whole state and a room like this takes no
 * `view`.
 */
export function joinRoom<Msg, Presence, State = unknown>(
  options: RoomOptions<Msg, Presence, State>,
): RoomSession<Msg, Presence, State> {
  type Events = RoomEvents<Msg, Presence, State>;
  const { create = true, parseState, report: reportState, resume, ...shared } = options;
  if (reportState !== undefined && typeof reportState !== "function")
    throw new TypeError("report must be a function");
  let currentName = shared.name;
  const sessionOpts = () => ({ ...shared, name: currentName });
  const { selfId } = shared;

  const handlers: { [E in keyof Events]: Set<Events[E]> } = {
    message: new Set(),
    presence: new Set(),
    peers: new Set(),
    state: new Set(),
    status: new Set(),
    error: new Set(),
    role: new Set(),
  };
  const emit = <E extends keyof Events>(event: E, ...args: Parameters<Events[E]>) => {
    for (const handler of handlers[event]) (handler as (...a: typeof args) => void)(...args);
  };
  const report = (error: NetError) => {
    if (handlers.error.size === 0)
      console.warn(`[net] ${error.code}: ${error.message}`, error.cause ?? "");
    emit("error", error);
  };

  /** `claiming` is a host session that the Worker has not yet said holds the room. To the game it is still a peer. */
  let phase: "peer" | "claiming" | "host" = "peer";
  let inner: Session<Msg, Presence, State>;
  let host: HostSession<Msg, Presence, State> | null = null;
  let unsubscribe: (() => void)[] = [];
  let status: ConnectionStatus = "connecting";
  let peers: PeerInfo[] = [];
  /** The last roster a host sent, which is the order players stand for election in. */
  let roster: PeerInfo[] = [];
  let held: State | undefined = resume?.state;
  let version = resume?.version ?? 0;
  const kept = () => (held === undefined ? undefined : { state: held, version });
  let inRoom = false;
  let claimTimer: ReturnType<typeof setTimeout> | undefined;

  const setStatus = (next: ConnectionStatus) => {
    if (status === next || status === "closed") return;
    status = next;
    emit("status", next);
  };
  const setPeers = (next: PeerInfo[]) => {
    peers = next;
    emit("peers", next);
  };
  const waiting = (): ConnectionStatus => (inRoom ? "reconnecting" : "connecting");

  const leave = () => {
    clearTimeout(claimTimer);
    claimTimer = undefined;
    for (const off of unsubscribe.splice(0)) off();
    inner.close();
    host = null;
  };

  const shutdown = () => {
    leave();
    setStatus("closed");
  };

  /** This client's place among the players the last host had connected, the host itself aside. */
  const rank = () => {
    const hostId = roster[0]?.id;
    const line = roster.filter((peer) => peer.connected && peer.id !== hostId);
    const place = line.findIndex((peer) => peer.id === selfId);
    return place === -1 ? line.length : place;
  };

  const follow = () => {
    phase = "peer";
    const session = peerSession<Msg, Presence, State>(
      { ...sessionOpts(), ...(parseState && { parseState }) },
      { resume: kept() },
    );
    inner = session;
    unsubscribe = [
      session.on("message", (msg, from) => emit("message", msg, from)),
      session.on("presence", (presence, from) => emit("presence", presence, from)),
      session.on("peers", (next) => {
        if (next.some((peer) => peer.connected && peer.id !== selfId)) roster = next;
        setPeers(next);
      }),
      session.on("state", (state) => {
        held = state;
        version = session.version;
        reportState?.(state);
        emit("state", state);
      }),
      session.on("status", (next) => {
        if (next === "closed") return;
        if (next === "connected") {
          inRoom = true;
          clearTimeout(claimTimer);
          claimTimer = undefined;
        }
        setStatus(next);
      }),
      session.on("error", (error) => {
        if (error.code === "no-host" && (create || inRoom)) {
          if (claimTimer !== undefined) return;
          const wait = rank() * ELECTION_STEP_MS;
          if (wait === 0) claim();
          else claimTimer = setTimeout(claim, wait);
          return;
        }
        report(error);
        if (error.fatal) shutdown();
      }),
    ];
  };

  const claim = () => {
    claimTimer = undefined;
    if (phase !== "peer" || inner.status === "connected") return;
    leave();
    phase = "claiming";
    const session = hostSession<Msg, Presence, State, State>(sessionOpts(), {
      resume: kept(),
      adopt: parseState ?? ((raw) => raw as State),
    });
    inner = host = session;
    unsubscribe = [
      session.on("message", (msg, from) => emit("message", msg, from)),
      session.on("presence", (presence, from) => emit("presence", presence, from)),
      session.on("peers", (next) => {
        if (phase === "host") setPeers(next);
      }),
      // A player who joined held a newer state than this host did, and the room goes on from theirs.
      session.on("state", (state) => {
        held = state;
        version = session.version;
        reportState?.(state);
        emit("state", state);
      }),
      session.on("status", (next) => {
        if (next === "closed") return;
        if (next === "connected" && phase === "claiming") {
          phase = "host";
          inRoom = true;
          emit("role", "host");
          setPeers(session.peers);
        }
        if (phase === "host") setStatus(next);
      }),
      session.on("error", (error) => {
        // Another client hosts the room: it won the same election, or took the room while this one was away.
        if (error.code === "host-taken") {
          const wasHost = phase === "host";
          leave();
          follow();
          if (wasHost) emit("role", "peer");
          setStatus(waiting());
          return;
        }
        report(error);
        if (error.fatal) shutdown();
      }),
    ];
    setStatus(waiting());
  };

  const hosting = (what: string) => {
    if (phase !== "host" || !host) throw new Error(`Only the room's host can ${what}`);
    return host;
  };
  const assertOpen = () => {
    if (status === "closed") throw new Error("Session is closed");
  };

  follow();
  peers = inner!.peers;
  if (held !== undefined) reportState?.(held);

  return {
    selfId,
    get room() {
      return inner.room;
    },
    get role() {
      return phase === "host" ? "host" : "peer";
    },
    get status() {
      return status;
    },
    get peers() {
      return peers;
    },
    get state() {
      return held;
    },
    get version() {
      return version;
    },
    send(msg, to) {
      assertOpen();
      return phase === "claiming" ? false : inner.send(msg, to);
    },
    sendPresence(presence) {
      assertOpen();
      if (phase !== "claiming") inner.sendPresence(presence);
    },
    setState(state) {
      assertOpen();
      const session = hosting("set the state");
      if (held === state) return;
      session.setState(state);
      held = state;
      version = session.version;
      reportState?.(state);
    },
    remove(peer, reason) {
      assertOpen();
      hosting("remove a player").remove(peer, reason);
    },
    publish(info) {
      assertOpen();
      hosting("publish the room").publish(info);
    },
    setName(name) {
      assertOpen();
      if (typeof name !== "string" || name.trim() === "")
        throw new TypeError("name must be a non-empty string");
      currentName = name.trim();
      inner.setName(currentName);
    },
    on(event: keyof Events, handler: Events[keyof Events]) {
      const set = handlers[event] as Set<typeof handler>;
      set.add(handler);
      return () => void set.delete(handler);
    },
    close() {
      if (status !== "closed") shutdown();
    },
  };
}
