import {
  createGameId,
  createGameReporter,
  createHost,
  createWebRtcTransport,
  joinHost,
  joinRoom,
  peerId,
  type ConnectionStatus,
  type GameReporter,
  type HostSession,
  type NetErrorCode,
  type PeerId,
  type PeerInfo,
  type RoomListing,
  type RoomSession,
  type Session,
} from "../../src/index.ts";

export type DemoMsg = { kind: "seq"; n: number } | { kind: "blob"; text: string };
export type Cursor = { x: number; y: number };
/** A game with something to hide: with `?view=1` the host sends each player only its own hand. */
export type Game = {
  turn: number;
  hands: Record<string, number[]>;
  deck: number[];
  gameId?: string;
  over?: boolean;
};

export type DemoState = {
  /** With `?elect=1` the room elects its host, and this changes as this browser starts or stops hosting it. */
  role: "host" | "peer";
  roles: ("host" | "peer")[];
  selfId: PeerId;
  status: ConnectionStatus;
  statuses: ConnectionStatus[];
  peers: PeerInfo[];
  received: { msg: DemoMsg; from: PeerId }[];
  cursors: Record<string, Cursor>;
  cursorUpdates: number;
  errors: { code: NetErrorCode; message: string }[];
  /** What this browser holds of the game: on a peer, each state as it arrived. */
  game: unknown;
  games: unknown[];
  rooms: RoomListing[] | null;
};

export type Demo = {
  state: DemoState;
  send(msg: DemoMsg, to?: string): boolean;
  sendSeq(count: number, to?: string): void;
  sendBlob(size: number, seed: number, to?: string): void;
  hasBlob(size: number, seed: number, from: string): boolean;
  seqFrom(from: string): number[];
  setGame(game: Game): void;
  createGameId(room?: string): string;
  pendingReports(): number;
  publish(info: unknown): void;
  setName(name: string): void;
  remove(id: string, reason?: string): void;
  close(): void;
};

const parseMsg = (raw: unknown): DemoMsg => {
  const value = raw as DemoMsg;
  if (value?.kind === "seq" && Number.isInteger(value.n)) return { kind: "seq", n: value.n };
  if (value?.kind === "blob" && typeof value.text === "string")
    return { kind: "blob", text: value.text };
  throw new Error("Not a demo message");
};

const parsePresence = (raw: unknown): Cursor => {
  const value = raw as Cursor;
  if (!Number.isFinite(value?.x) || !Number.isFinite(value?.y)) throw new Error("Not a cursor");
  return { x: value.x, y: value.y };
};

const params = new URLSearchParams(location.search);
const required = (key: string) => {
  const value = params.get(key);
  if (!value) throw new Error(`Missing ?${key}=`);
  return value;
};
const elect = params.has("elect");
const role = !elect && required("role") === "host" ? "host" : "peer";
const selfId = peerId(required("id"));

const transport = createWebRtcTransport({
  signalUrl: required("signal"),
  secret: params.get("secret") ?? undefined,
});
const options = {
  selfId,
  name: params.get("name") ?? selfId,
  room: params.get("room") ?? undefined,
  password: params.get("password") ?? undefined,
  transport,
  parseMsg,
  parsePresence,
};

const reporter: GameReporter<{ turn: number }> | null = params.has("report")
  ? createGameReporter<{ turn: number }>({
      url: "/api/games",
      storageKey: `demo-reports:${selfId}`,
      retryMs: 400,
    })
  : null;
const reportGame = reporter
  ? reporter.observe<Game>((game) =>
      game.gameId && game.over ? { id: game.gameId, entry: { turn: game.turn } } : null,
    )
  : undefined;

/** `?resume=7` enters holding a game at its seventh turn, as a browser that kept one from before would. */
const kept = Number(params.get("resume"));
const elected: RoomSession<DemoMsg, Cursor, Game> | null = elect
  ? joinRoom<DemoMsg, Cursor, Game>({
      ...options,
      create: !params.has("nocreate"),
      ...(kept > 0 && { resume: { state: { turn: kept, hands: {}, deck: [] }, version: kept } }),
      ...(reportGame && { report: reportGame }),
    })
  : null;
const fixedHost: HostSession<DemoMsg, Cursor, Game> | null =
  role === "host"
    ? createHost<DemoMsg, Cursor, Game, unknown>({
        ...options,
        takeover: params.has("takeover"),
        view: params.has("view")
          ? (game, id) => ({ turn: game.turn, hand: game.hands[id] ?? [] })
          : undefined,
      })
    : null;
const session: Session<DemoMsg, Cursor, unknown> =
  elected ?? fixedHost ?? joinHost<DemoMsg, Cursor>(options);
/** The session to host through, while this browser hosts its room. */
const hosting = () => (elected ? (elected.role === "host" ? elected : null) : fixedHost);

const state: DemoState = {
  role,
  roles: [],
  selfId,
  status: session.status,
  statuses: [session.status],
  peers: session.peers,
  received: [],
  cursors: {},
  cursorUpdates: 0,
  errors: [],
  game: session.state,
  games: [],
  rooms: null,
};

const $ = (id: string) => document.getElementById(id)!;

const render = () => {
  $("status").textContent = `${state.role} ${selfId} in ${session.room}: ${state.status}`;
  ($("turn") as HTMLButtonElement).hidden = !hosting();
  $("game").textContent = state.game === undefined ? "" : JSON.stringify(state.game);
  $("rooms").textContent =
    state.rooms?.map((entry) => `${entry.room} ${JSON.stringify(entry.info)}`).join(", ") ?? "";
  $("peers").replaceChildren(
    ...state.peers.map((peer) => {
      const li = document.createElement("li");
      li.textContent = `${peer.name} (${peer.id})${peer.connected ? "" : " offline"}`;
      return li;
    }),
  );
  $("cursors").replaceChildren(
    ...Object.entries(state.cursors).map(([id, cursor]) => {
      const el = document.createElement("div");
      el.className = "cursor";
      el.style.left = `${cursor.x}px`;
      el.style.top = `${cursor.y}px`;
      el.textContent = id;
      return el;
    }),
  );
};

const log = (text: string) => {
  const li = document.createElement("li");
  li.textContent = text;
  $("log").append(li);
};

session.on("status", (status) => {
  state.status = status;
  state.statuses.push(status);
  render();
});
session.on("peers", (peers) => {
  state.peers = peers;
  for (const peer of peers) if (!peer.connected) delete state.cursors[peer.id];
  render();
});
session.on("message", (msg, from) => {
  state.received.push({ msg, from });
  log(msg.kind === "seq" ? `#${msg.n} from ${from}` : `${msg.text.length} chars from ${from}`);
});
session.on("state", (game) => {
  state.game = game;
  state.games.push(game);
  render();
});
session.on("presence", (cursor, from) => {
  state.cursors[from] = cursor;
  state.cursorUpdates++;
  render();
});
session.on("error", (error) => {
  state.errors.push({ code: error.code, message: error.message });
  log(`error ${error.code}: ${error.message}`);
});
elected?.on("role", (next) => {
  state.role = next;
  state.roles.push(next);
  state.game = elected.state;
  if (elected.state !== undefined) state.games.push(elected.state);
  log(`now the ${next}`);
  render();
});
const stopWatching = transport.watchRooms((rooms) => {
  state.rooms = rooms;
  render();
});

document.addEventListener("pointermove", (event) =>
  session.sendPresence({ x: event.clientX, y: event.clientY }),
);

const asHost = (what: string) => {
  const host = hosting();
  if (!host) throw new Error(`Only the host can ${what}`);
  return host;
};
const setGame = (game: Game) => {
  asHost("set the game").setState(game);
  state.game = game;
  render();
};
($("turn") as HTMLButtonElement).onclick = () => {
  const host = asHost("take a turn");
  const game = host.state ?? { turn: 0, hands: {}, deck: [] };
  const hands = Object.fromEntries(
    host.peers.map((peer) => [peer.id, [...(game.hands[peer.id] ?? []), game.turn + 1]]),
  );
  setGame({ ...game, turn: game.turn + 1, hands });
};

/** Deterministic text so a receiver can check a big payload without it crossing the test harness. */
const makeText = (size: number, seed: number) => {
  const chars: string[] = [];
  for (let i = 0; i < size; i++) chars.push(String.fromCharCode(33 + ((i * 31 + seed) % 90)));
  return chars.join("");
};
const target = (to?: string) => (to === undefined ? undefined : peerId(to));

const demo: Demo = {
  state,
  send: (msg, to) => session.send(msg, target(to)),
  sendSeq(count, to) {
    for (let n = 0; n < count; n++) session.send({ kind: "seq", n }, target(to));
  },
  sendBlob(size, seed, to) {
    session.send({ kind: "blob", text: makeText(size, seed) }, target(to));
  },
  hasBlob(size, seed, from) {
    const expected = makeText(size, seed);
    return state.received.some(
      (r) => r.from === from && r.msg.kind === "blob" && r.msg.text === expected,
    );
  },
  seqFrom: (from) =>
    state.received.flatMap((r) => (r.from === from && r.msg.kind === "seq" ? [r.msg.n] : [])),
  setGame,
  createGameId,
  pendingReports: () => reporter?.pending.length ?? 0,
  publish(info) {
    asHost("publish its room").publish(info);
  },
  setName(name) {
    session.setName(name);
  },
  remove(id, reason) {
    asHost("remove a player").remove(peerId(id), reason);
  },
  close() {
    stopWatching();
    reporter?.close();
    session.close();
  },
};
Object.assign(globalThis, { demo });

render();
