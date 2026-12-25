import { hashRoomPassword } from "./hash.ts";
import { applyPatches, diff, frozen } from "./patch.ts";
import { MAX_ROOM_INFO_LENGTH } from "./signal-protocol.ts";
import type { Link, LinkHandlers } from "./transport.ts";
import {
  NetError,
  peerId,
  roomName,
  type ConnectionStatus,
  type HostOptions,
  type HostSession,
  type PeerId,
  type PeerInfo,
  type PeerOptions,
  type Session,
  type SessionEvents,
  type SessionOptions,
} from "./types.ts";
import {
  createReassembler,
  decodeLossy,
  encodeLossy,
  encodeReliable,
  type ReliableWire,
} from "./wire.ts";

/** Long enough for a `replaced` or `removed` notice to flush before the host tears the link down. */
const NOTICE_GRACE_MS = 1_000;

/** A state with the number of changes it has been through. */
export type Kept<State> = { state: State; version: number };

export function createHost<Msg, Presence, State = unknown, View = State>(
  options: HostOptions<Msg, Presence, State, View>,
): HostSession<Msg, Presence, State> {
  return hostSession(options, {});
}

/**
 * `createHost`, with what a room that elects its host adds: it starts from the state this client `resume`s, and it
 * `adopt`s a newer state from any peer that holds one, so that the room goes on from the newest state anyone has.
 */
export function hostSession<Msg, Presence, State, View>(
  options: HostOptions<Msg, Presence, State, View>,
  extra: { resume?: Kept<State> | undefined; adopt?: (raw: unknown) => State },
): HostSession<Msg, Presence, State> {
  const config = resolveOptions(options);
  const { selfId, room, transport } = config;
  const { view, report } = options;
  if (view !== undefined && typeof view !== "function")
    throw new TypeError("view must be a function");
  if (report !== undefined && typeof report !== "function")
    throw new TypeError("report must be a function");
  const core = createCore<Msg, Presence, State>(config);
  const roster = new Map<PeerId, PeerInfo>([
    [selfId, { id: selfId, name: config.name, connected: true }],
  ]);
  const links = new Map<PeerId, Link>();
  /** Links whose peer has not said hello yet. They are in nobody's roster, and closing the session closes them too. */
  const unjoined = new Set<Link>();

  /** `seq` counts the changes to the state. Each peer is remembered by the last one it was sent and what it showed. */
  let held: { state: State } | null = extra.resume ? { state: extra.resume.state } : null;
  let seq = extra.resume?.version ?? 0;
  const sent = new Map<PeerId, { seq: number; view: unknown }>();
  /** Peers that mirror the same state are sent the same frames, worked out once. */
  let shared: {
    seq: number;
    base: number;
    before: unknown;
    after: unknown;
    frames: Uint8Array[] | null;
  } | null = null;

  const sendState = (id: PeerId, link: Link) => {
    if (!held) return;
    const next = view ? view(held.state, id) : held.state;
    const last = sent.get(id);
    if (!last) {
      sendFrames(encodeReliable({ t: "state", seq, state: next }), link);
      sent.set(id, { seq, view: next });
      return;
    }
    if (last.view === next) return;
    if (
      shared?.seq !== seq ||
      shared.base !== last.seq ||
      shared.before !== last.view ||
      shared.after !== next
    ) {
      const patch = diff(last.view, next);
      shared = {
        seq,
        base: last.seq,
        before: last.view,
        after: next,
        frames: patch.length ? encodeReliable({ t: "patch", seq, base: last.seq, patch }) : null,
      };
    }
    if (shared.frames) sendFrames(shared.frames, link);
    sent.set(id, { seq: shared.frames ? seq : last.seq, view: next });
  };

  const sendRoster = () => {
    const peers = [...roster.values()];
    core.peers = peers;
    const frames = encodeReliable({ t: "roster", peers });
    for (const link of links.values()) sendFrames(frames, link);
    return peers;
  };

  /** The links a presence frame is still owed to, so that one backed-up lane does not send it to everyone again. */
  let owed: { frame: Uint8Array; links: Link[] } | null = null;
  const presence = createPresenceSender(config.presenceHz, (frame) => {
    const targets = owed?.frame === frame ? owed.links : [...links.values()];
    const refused = targets.filter(
      (link) => links.get(link.remoteId) === link && !link.sendLossy(frame),
    );
    owed = refused.length ? { frame, links: refused } : null;
    return owed === null;
  });

  const accept = (link: Link): LinkHandlers => {
    const id = link.remoteId;
    const reassembler = createReassembler();
    let joined = false;
    if (core.status === "closed") link.close();
    else unjoined.add(link);

    const onReliable = (wire: ReliableWire) => {
      if (core.status === "closed") return;
      if (!joined) {
        if (wire.t !== "hello") throw new NetError("protocol", `Peer ${id} spoke before hello`);
        joined = true;
        unjoined.delete(link);
        const previous = links.get(id);
        links.set(id, link);
        if (previous) dismiss(previous, { t: "replaced" });
        roster.set(id, { id, name: wire.name, connected: true });
        sent.delete(id);
        const peers = sendRoster();
        if (extra.adopt && wire.seq !== undefined && wire.seq > seq)
          sendFrames(encodeReliable({ t: "want" }), link);
        else sendState(id, link);
        core.emit("peers", peers);
        return;
      }
      if (links.get(id) !== link) return;
      if (wire.t === "msg") core.deliverMessage(wire.d, id);
      else if (wire.t === "rename") {
        const nextName = wire.name.trim();
        const entry = roster.get(id);
        if (nextName && entry && entry.name !== nextName) {
          roster.set(id, { ...entry, name: nextName });
          core.emit("peers", sendRoster());
        }
      } else if (wire.t === "state") {
        if (!extra.adopt || wire.seq <= seq) return sendState(id, link);
        let state: State;
        try {
          state = extra.adopt(wire.state);
        } catch (error) {
          core.report(
            new NetError("invalid-state", `Dropped a state from ${id} that failed parsing`, {
              cause: error,
            }),
          );
          return sendState(id, link);
        }
        held = { state };
        seq = wire.seq;
        sent.clear();
        if (!view) sent.set(id, { seq, view: state });
        for (const [otherId, other] of links) sendState(otherId, other);
        report?.(state);
        core.emit("state", state);
      } else if (wire.t === "resync") {
        sent.delete(id);
        sendState(id, link);
      } else throw new NetError("protocol", `Unexpected ${wire.t} from peer ${id}`);
    };

    return {
      frame(lane, frame) {
        core.guard(() => {
          if (lane === "reliable") {
            const wire = reassembler.push(frame);
            if (wire) onReliable(wire);
            return;
          }
          if (links.get(id) !== link) return;
          const presenceValue = core.parsePresence(decodeLossy(frame).d);
          if (presenceValue === undefined) return;
          const relay = encodeLossy({ d: presenceValue.value, from: id });
          for (const [otherId, other] of links) if (otherId !== id) other.sendLossy(relay);
          core.emit("presence", presenceValue.value, id);
        });
      },
      close() {
        unjoined.delete(link);
        if (links.get(id) !== link) return;
        links.delete(id);
        sent.delete(id);
        const entry = roster.get(id);
        if (entry) roster.set(id, { ...entry, connected: false });
        core.emit("peers", sendRoster());
      },
    };
  };

  const listener = transport.listen(
    room,
    selfId,
    {
      link: accept,
      status: (status) => core.setStatus(status),
      fail: (error) => {
        core.report(error);
        session.close();
      },
    },
    {
      takeover: options.takeover === true,
      ...(config.passHash !== undefined && { passHash: config.passHash }),
    },
  );

  core.peers = [...roster.values()];
  if (held) report?.(held.state);

  const session: HostSession<Msg, Presence, State> = {
    role: "host",
    selfId,
    room,
    get status() {
      return core.status;
    },
    get peers() {
      return core.peers;
    },
    get state() {
      return held?.state;
    },
    get version() {
      return seq;
    },
    send(msg, to) {
      core.assertOpen();
      const frames = encodeReliable({ t: "msg", d: msg });
      if (to === undefined || typeof to === "object") {
        for (const [id, link] of links) if (id !== to?.except) sendFrames(frames, link);
        return true;
      }
      if (!roster.has(to)) throw new Error(`Unknown peer ${to}`);
      const link = links.get(to);
      if (link) sendFrames(frames, link);
      return link !== undefined;
    },
    sendPresence(value) {
      core.assertOpen();
      presence.push(encodeLossy({ d: value, from: selfId }));
    },
    setState(state) {
      core.assertOpen();
      if (held?.state === state) return;
      held = { state };
      seq++;
      for (const [id, link] of links) sendState(id, link);
      report?.(state);
    },
    remove(peer, reason = "The host removed you from the room") {
      core.assertOpen();
      if (peer === selfId) throw new Error("The host cannot remove itself; close the session");
      if (!roster.has(peer)) return;
      const link = links.get(peer);
      links.delete(peer);
      sent.delete(peer);
      roster.delete(peer);
      if (link) dismiss(link, { t: "removed", reason });
      core.emit("peers", sendRoster());
    },
    publish(info) {
      core.assertOpen();
      const length = info === null ? 0 : JSON.stringify(info).length;
      if (length > MAX_ROOM_INFO_LENGTH)
        throw new RangeError(
          `Room info is ${length} characters of JSON; the limit is ${MAX_ROOM_INFO_LENGTH}`,
        );
      listener.publish(info);
    },
    setName(name) {
      core.assertOpen();
      const next = assertName(name);
      const entry = roster.get(selfId);
      if (entry && entry.name !== next) {
        roster.set(selfId, { ...entry, name: next });
        core.emit("peers", sendRoster());
      }
    },
    on: core.on,
    close() {
      if (core.status === "closed") return;
      presence.stop();
      listener.close();
      for (const link of [...links.values(), ...unjoined]) link.close();
      links.clear();
      unjoined.clear();
      sent.clear();
      core.setStatus("closed");
    },
  };
  return session;
}

function sendFrames(frames: Uint8Array[], link: Link) {
  for (const frame of frames) link.sendReliable(frame);
}

/** Tells a peer why its link is ending, then ends it. */
function dismiss(link: Link, notice: ReliableWire) {
  sendFrames(encodeReliable(notice), link);
  setTimeout(() => link.close(), NOTICE_GRACE_MS);
}

export function joinHost<Msg, Presence, State = unknown>(
  options: PeerOptions<Msg, Presence, State>,
): Session<Msg, Presence, State> {
  return peerSession(options, {});
}

/** `joinHost`, holding from the start the state this client `resume`s, which it offers to a host that has an older one. */
export function peerSession<Msg, Presence, State>(
  options: PeerOptions<Msg, Presence, State>,
  extra: { resume?: Kept<State> | undefined },
): Session<Msg, Presence, State> {
  const config = resolveOptions(options);
  const { selfId, room, transport } = config;
  const parseState = options.parseState ?? ((raw: unknown) => raw as State);
  if (typeof parseState !== "function") throw new TypeError("parseState must be a function");
  const { report } = options;
  if (report !== undefined && typeof report !== "function")
    throw new TypeError("report must be a function");
  const core = createCore<Msg, Presence, State>(config);
  let currentName = config.name;
  const stop = new AbortController();
  let link: Link | null = null;
  /** The state as change `seq` left it. */
  let mirror: { seq: number; state: State } | null = extra.resume
    ? { seq: extra.resume.version, state: frozen(extra.resume.state) }
    : null;
  if (mirror) report?.(mirror.state);
  /** Whether `mirror` came over the link that is up. Until it has, only a whole state is taken. */
  let synced = false;
  /** True from asking the host for the whole state until it arrives, so it is asked for once. */
  let asked = false;

  const presence = createPresenceSender(
    config.presenceHz,
    (frame) => link?.sendLossy(frame) ?? true,
  );

  const fail = (error: NetError) => {
    core.report(error);
    session.close();
  };

  const onState = (wire: Extract<ReliableWire, { t: "state" | "patch" }>, from: Link) => {
    if (wire.t === "state") {
      let state: State;
      try {
        state = parseState(wire.state);
      } catch (error) {
        return core.report(
          new NetError("invalid-state", "Dropped a state from the host that failed parsing", {
            cause: error,
          }),
        );
      }
      mirror = { seq: wire.seq, state: frozen(state) };
      synced = true;
      asked = false;
    } else {
      let next: State | undefined;
      if (mirror && synced && wire.base === mirror.seq) {
        try {
          next = frozen(applyPatches(mirror.state, wire.patch));
        } catch (error) {
          core.report(
            new NetError("protocol", "A change from the host does not fit the state held", {
              cause: error,
            }),
          );
        }
      }
      if (next === undefined) {
        if (!asked) sendFrames(encodeReliable({ t: "resync" }), from);
        asked = true;
        return;
      }
      mirror = { seq: wire.seq, state: next };
    }
    report?.(mirror.state);
    core.emit("state", mirror.state);
  };

  /** Resolves when the link it opened goes away. */
  const connectOnce = async (): Promise<void> => {
    const reassembler = createReassembler();
    const { promise: lost, resolve: onLost } = Promise.withResolvers<void>();
    let current: Link | null = null;
    current = await transport.connect(
      room,
      selfId,
      {
        frame(lane, frame) {
          if (!current || link !== current) return;
          const host = current;
          core.guard(() => {
            if (lane === "lossy") {
              const wire = decodeLossy(frame);
              if (!wire.from) throw new NetError("protocol", "Presence from host lacks a sender");
              const presenceValue = core.parsePresence(wire.d);
              if (presenceValue !== undefined)
                core.emit("presence", presenceValue.value, wire.from);
              return;
            }
            const wire = reassembler.push(frame);
            if (!wire) return;
            if (wire.t === "roster") {
              core.peers = wire.peers;
              core.emit("peers", wire.peers);
            } else if (wire.t === "msg") core.deliverMessage(wire.d, host.remoteId);
            else if (wire.t === "state" || wire.t === "patch") onState(wire, host);
            else if (wire.t === "want") {
              if (mirror)
                sendFrames(
                  encodeReliable({ t: "state", seq: mirror.seq, state: mirror.state }),
                  host,
                );
            }
            else if (wire.t === "replaced")
              fail(new NetError("replaced", "This player joined the room from another tab"));
            else if (wire.t === "removed") fail(new NetError("removed", wire.reason));
            else throw new NetError("protocol", `Unexpected ${wire.t} from host`);
          });
        },
        close() {
          if (link === current) link = null;
          onLost();
        },
        noHost() {
          core.report(new NetError("no-host", `Nobody is hosting room ${room}`));
        },
      },
      stop.signal,
      config.passHash !== undefined ? { passHash: config.passHash } : undefined,
    );
    if (stop.signal.aborted) {
      current.close();
      return;
    }
    link = current;
    synced = false;
    asked = false;
    sendFrames(
      encodeReliable({ t: "hello", name: currentName, ...(mirror && { seq: mirror.seq }) }),
      current,
    );
    core.setStatus("connected");
    await lost;
    if (stop.signal.aborted) return;
    core.peers = core.peers.map((peer) =>
      peer.id === selfId ? peer : { ...peer, connected: false },
    );
    core.emit("peers", core.peers);
  };

  const run = async () => {
    for (let failures = 0; !stop.signal.aborted;) {
      try {
        await connectOnce();
        failures = 0;
      } catch (error) {
        if (error instanceof NetError && error.fatal) return fail(error);
        failures++;
      }
      if (stop.signal.aborted) return;
      core.setStatus(core.status === "connecting" ? "connecting" : "reconnecting");
      // A link that was up and went away is tried again at once: only attempts that fail back off.
      if (failures > 0) await sleep(backoffMs(failures), stop.signal);
    }
  };
  void run();

  const session: Session<Msg, Presence, State> = {
    role: "peer",
    selfId,
    room,
    get status() {
      return core.status;
    },
    get peers() {
      return core.peers;
    },
    get state() {
      return mirror?.state;
    },
    get version() {
      return mirror?.seq ?? 0;
    },
    send(msg, to) {
      core.assertOpen();
      if (to !== undefined) throw new Error("A peer can only send to the host; omit `to`");
      if (link) sendFrames(encodeReliable({ t: "msg", d: msg }), link);
      return link !== null;
    },
    sendPresence(value) {
      core.assertOpen();
      presence.push(encodeLossy({ d: value }));
    },
    setName(name) {
      core.assertOpen();
      const next = assertName(name);
      if (currentName === next) return;
      currentName = next;
      if (link) sendFrames(encodeReliable({ t: "rename", name: next }), link);
    },
    on: core.on,
    close() {
      if (core.status === "closed") return;
      stop.abort();
      presence.stop();
      link?.close();
      link = null;
      core.setStatus("closed");
    },
  };
  return session;
}

type ResolvedOptions<Msg, Presence> = Required<
  Omit<SessionOptions<Msg, Presence>, "password">
> & {
  passHash?: string;
};

export function assertName(value: string): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new TypeError("name must be a non-empty string");
  return value.trim();
}

function resolveOptions<Msg, Presence>(
  options: SessionOptions<Msg, Presence>,
): ResolvedOptions<Msg, Presence> {
  const { selfId, transport, parseMsg, parsePresence, presenceHz = 30, password } = options;
  peerId(selfId);
  const room = roomName(options.room);
  const name = assertName(options.name);
  if (password !== undefined && typeof password !== "string")
    throw new TypeError("password must be a string");
  if (
    typeof transport?.listen !== "function" ||
    typeof transport.connect !== "function" ||
    typeof transport.watchRooms !== "function"
  )
    throw new TypeError(
      "transport must come from createWebRtcTransport() or createMemoryTransport()",
    );
  if (typeof parseMsg !== "function" || typeof parsePresence !== "function")
    throw new TypeError("parseMsg and parsePresence must be functions");
  if (!Number.isFinite(presenceHz) || presenceHz <= 0 || presenceHz > 120)
    throw new RangeError("presenceHz must be in (0, 120]");
  const passHash = password ? hashRoomPassword(room, password) : undefined;
  return {
    selfId,
    name,
    transport,
    room,
    parseMsg,
    parsePresence,
    presenceHz,
    ...(passHash !== undefined && { passHash }),
  };
}

type Handlers<Msg, Presence, State> = {
  [E in keyof SessionEvents<Msg, Presence, State>]: Set<SessionEvents<Msg, Presence, State>[E]>;
};

function createCore<Msg, Presence, State>(config: ResolvedOptions<Msg, Presence>) {
  type Events = SessionEvents<Msg, Presence, State>;
  const handlers: Handlers<Msg, Presence, State> = {
    message: new Set(),
    presence: new Set(),
    peers: new Set(),
    state: new Set(),
    status: new Set(),
    error: new Set(),
  };

  const emit = <E extends keyof Events>(event: E, ...args: Parameters<Events[E]>) => {
    for (const handler of handlers[event]) (handler as (...a: typeof args) => void)(...args);
  };

  const report = (error: NetError) => {
    if (handlers.error.size === 0)
      console.warn(`[net] ${error.code}: ${error.message}`, error.cause ?? "");
    emit("error", error);
  };

  const core = {
    status: "connecting" as ConnectionStatus,
    peers: [] as PeerInfo[],
    emit,
    report,
    on<E extends keyof Events>(event: E, handler: Events[E]) {
      const set = handlers[event] as Set<Events[E]>;
      set.add(handler);
      return () => void set.delete(handler);
    },
    setStatus(status: ConnectionStatus) {
      if (core.status === status || core.status === "closed") return;
      core.status = status;
      emit("status", status);
    },
    assertOpen() {
      if (core.status === "closed") throw new Error("Session is closed");
    },
    /** Runs frame handling, turning protocol errors into reports so one bad frame never kills the link. */
    guard(handle: () => void) {
      try {
        handle();
      } catch (error) {
        if (error instanceof NetError) report(error);
        else throw error;
      }
    },
    deliverMessage(raw: unknown, from: PeerId) {
      let msg: Msg;
      try {
        msg = config.parseMsg(raw);
      } catch (error) {
        return report(
          new NetError("invalid-message", `Dropped a message from ${from} that failed parsing`, {
            cause: error,
          }),
        );
      }
      emit("message", msg, from);
    },
    parsePresence(raw: unknown): { value: Presence } | undefined {
      try {
        return { value: config.parsePresence(raw) };
      } catch (error) {
        report(
          new NetError("invalid-presence", "Dropped presence that failed parsing", {
            cause: error,
          }),
        );
        return undefined;
      }
    },
  };
  return core;
}

/**
 * Keeps only the newest frame and sends it at most `hz` times a second. A send the lane refuses keeps that frame
 * pending for the next tick instead of queueing it, so a backed-up lane never replays stale values.
 */
function createPresenceSender(hz: number, send: (frame: Uint8Array) => boolean) {
  const intervalMs = 1000 / hz;
  let pending: Uint8Array | null = null;
  let lastSentAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(flush, Math.max(0, lastSentAt + intervalMs - performance.now()));
  };
  const flush = () => {
    timer = null;
    if (!pending) return;
    lastSentAt = performance.now();
    if (send(pending)) pending = null;
    else schedule();
  };

  return {
    push(frame: Uint8Array) {
      pending = frame;
      schedule();
    },
    stop() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}

function backoffMs(failures: number): number {
  const base = Math.min(5_000, 250 * 2 ** failures);
  return base / 2 + (Math.random() * base) / 2;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
