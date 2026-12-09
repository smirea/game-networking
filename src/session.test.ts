import { afterEach, describe, expect, test } from "bun:test";
import {
  createHost,
  createMemoryTransport,
  joinHost,
  joinRoom,
  peerId,
  type HostSession,
  type MemoryTransport,
  type NetError,
  type PeerId,
  type PeerInfo,
  type RoomListing,
  type RoomSession,
  type Session,
} from "./index.ts";

type Msg = { n: number; text?: string };
type Cursor = { x: number; y: number };

const parseMsg = (raw: unknown): Msg => {
  const value = raw as Msg;
  if (typeof value?.n !== "number") throw new Error("n must be a number");
  if (value.text !== undefined && typeof value.text !== "string")
    throw new Error("text must be a string");
  return { n: value.n, text: value.text };
};
const parsePresence = (raw: unknown): Cursor => {
  const value = raw as Cursor;
  if (typeof value?.x !== "number" || typeof value?.y !== "number") throw new Error("bad cursor");
  return { x: value.x, y: value.y };
};

const HOST = peerId("host");
const ALICE = peerId("alice");
const BOB = peerId("bob");

/** A game with something to hide: every player's hand, from everyone but its player. */
type Game = { turn: number; hands: Record<string, number[]> };
type View = { turn: number; hand: number[] };

type Recorded<S extends Session<Msg, Cursor, any> = Session<Msg, Cursor, any>> = {
  session: S;
  messages: { msg: Msg; from: PeerId }[];
  presence: { value: Cursor; from: PeerId }[];
  rosters: PeerInfo[][];
  states: unknown[];
  statuses: string[];
  errors: NetError[];
};

const open: { close(): void }[] = [];
afterEach(() => {
  for (const session of open.splice(0)) session.close();
});

function record<S extends Session<Msg, Cursor, any>>(session: S): Recorded<S> {
  open.push(session);
  const r: Recorded<S> = {
    session,
    messages: [],
    presence: [],
    rosters: [],
    states: [],
    statuses: [],
    errors: [],
  };
  session.on("message", (msg, from) => r.messages.push({ msg, from }));
  session.on("presence", (value, from) => r.presence.push({ value, from }));
  session.on("peers", (peers) => r.rosters.push(peers));
  session.on("state", (state) => r.states.push(state));
  session.on("status", (status) => r.statuses.push(status));
  session.on("error", (error) => r.errors.push(error));
  return r;
}

type Where = { room?: string; takeover?: boolean; password?: string };

function host(net: MemoryTransport, id = HOST, where: Where = {}) {
  return record<HostSession<Msg, Cursor, any>>(
    createHost({ selfId: id, name: `${id} name`, transport: net, parseMsg, parsePresence, ...where }),
  );
}

function peer(net: MemoryTransport, id: PeerId, where: Where = {}) {
  return record(
    joinHost({ selfId: id, name: `${id} name`, transport: net, parseMsg, parsePresence, ...where }),
  );
}

const connected = (r: Recorded) => r.session.peers.filter((p) => p.connected).map((p) => p.id);

/** The memory transport delivers on microtasks, so draining the event loop settles every exchange without a clock. */
async function settle() {
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
}

async function table() {
  const net = createMemoryTransport();
  const h = host(net);
  const a = peer(net, ALICE);
  const b = peer(net, BOB);
  await settle();
  expect([h, a, b].every((r) => r.session.peers.filter((p) => p.connected).length === 3)).toBe(
    true,
  );
  return { net, h, a, b };
}

describe("reliable messages", () => {
  test("a host broadcast reaches every peer once, in the order it was sent", async () => {
    const { h, a, b } = await table();
    for (let n = 0; n < 50; n++) h.session.send({ n });
    await settle();
    for (const r of [a, b]) {
      expect(r.messages.map((m) => m.msg.n)).toEqual([...Array(50).keys()]);
      expect(r.messages.every((m) => m.from === HOST)).toBe(true);
    }
  });

  test("a host relay reaches every peer but the one it came from", async () => {
    const { h, a, b } = await table();
    h.session.send({ n: 7 }, { except: ALICE });
    await settle();
    expect(a.messages).toEqual([]);
    expect(b.messages.map((m) => m.msg.n)).toEqual([7]);
  });

  test("a peer message reaches the host under the id of the link it came on", async () => {
    const { h, a, b } = await table();
    a.session.send({ n: 1 });
    b.session.send({ n: 2 });
    await settle();
    expect(h.messages.toSorted((x, y) => x.msg.n - y.msg.n)).toEqual([
      { msg: { n: 1, text: undefined }, from: ALICE },
      { msg: { n: 2, text: undefined }, from: BOB },
    ]);
  });

  test("a message larger than one frame arrives whole in both directions", async () => {
    const { h, a } = await table();
    const text =
      Array.from({ length: 500 * 1024 }, (_, i) => String.fromCharCode(32 + (i % 90))).join("") +
      "é✓🎲";
    h.session.send({ n: 1, text });
    a.session.send({ n: 2, text });
    await settle();
    expect(a.messages.map((m) => m.msg.text)).toEqual([text]);
    expect(h.messages.map((m) => m.msg.text)).toEqual([text]);
  });

  test("a message that fails parsing is reported and never delivered, and later messages still arrive", async () => {
    const { h, a } = await table();
    a.session.send({ n: "nope" } as never);
    a.session.send({ n: 2 });
    await settle();
    expect(h.messages.map((m) => m.msg.n)).toEqual([2]);
    expect(h.errors.map((e) => e.code)).toEqual(["invalid-message"]);
  });
});

describe("one host, one tab per player", () => {
  test("a second host is refused", async () => {
    const { net } = await table();
    const intruder = host(net, peerId("intruder"));
    await settle();
    expect(intruder.session.status).toBe("closed");
    expect(intruder.errors.map((e) => e.code)).toEqual(["host-taken"]);
  });

  test("the same id joining from a newer tab replaces the older one", async () => {
    const { net, h, a } = await table();
    const newer = peer(net, ALICE);
    await settle();
    expect(a.session.status).toBe("closed");
    expect(a.errors.map((e) => e.code)).toEqual(["replaced"]);
    expect(newer.session.status).toBe("connected");
    newer.session.send({ n: 1 });
    await settle();
    expect(h.messages.map((m) => m.from)).toEqual([ALICE]);
    expect(h.session.peers.filter((p) => p.id === ALICE)).toEqual([
      { id: ALICE, name: "alice name", connected: true },
    ]);
  });
});

describe("a room and its host", () => {
  test("a host that closes takes in nobody who was still on the way, and they find the next host", async () => {
    const net = createMemoryTransport();
    const h = host(net);
    const a = peer(net, ALICE);
    h.session.close();
    await settle();
    expect(a.session.status).not.toBe("connected");
    expect(a.states).toEqual([]);
    const next = host(net, peerId("host2"));
    await settle();
    expect(connected(a)).toEqual([peerId("host2"), ALICE]);
    expect(connected(next)).toEqual([peerId("host2"), ALICE]);
  });

  test("a tab that joins the room its own player hosts is turned away, and the room goes on", async () => {
    const { net, h, a } = await table();
    const twin = peer(net, HOST);
    await settle();
    expect(twin.session.status).toBe("closed");
    expect(twin.errors.map((e) => e.code)).toEqual(["replaced"]);
    expect(h.session.status).toBe("connected");
    expect(h.session.peers.find((p) => p.id === HOST)).toEqual({
      id: HOST,
      name: "host name",
      connected: true,
    });
    expect(connected(a)).toEqual([HOST, ALICE, BOB]);
  });
});

describe("rooms", () => {
  test("a message sent in one room reaches nobody in another", async () => {
    const net = createMemoryTransport();
    const red = host(net, HOST, { room: "red" });
    const blue = host(net, peerId("host2"), { room: "blue" });
    const a = peer(net, ALICE, { room: "red" });
    const b = peer(net, BOB, { room: "blue" });
    await settle();
    red.session.send({ n: 1 });
    b.session.send({ n: 2 });
    await settle();
    expect(a.messages.map((m) => m.msg.n)).toEqual([1]);
    expect(b.messages).toEqual([]);
    expect(blue.messages.map((m) => m.msg.n)).toEqual([2]);
    expect(red.messages).toEqual([]);
    expect(connected(red)).toEqual([HOST, ALICE]);
  });

  test("a peer that finds nobody hosting its room is told, and connects once a host arrives", async () => {
    const net = createMemoryTransport();
    const a = peer(net, ALICE, { room: "late" });
    await settle();
    expect(a.errors.map((e) => e.code)).toEqual(["no-host"]);
    expect(a.session.status).toBe("connecting");
    host(net, HOST, { room: "late" });
    await settle();
    expect(a.session.status).toBe("connected");
  });

  test("a host that takes a room over replaces the one there, and its peers follow", async () => {
    const { net, h, a, b } = await table();
    a.session.close();
    const taker = host(net, ALICE, { takeover: true });
    await settle();
    expect(h.session.status).toBe("closed");
    expect(h.errors.map((e) => e.code)).toEqual(["replaced"]);
    await settle();
    expect(b.session.status).toBe("connected");
    b.session.send({ n: 5 });
    await settle();
    expect(taker.messages).toEqual([{ msg: { n: 5, text: undefined }, from: BOB }]);
  });

  test("the room list holds the rooms whose host published something, as it last published it", async () => {
    const net = createMemoryTransport();
    const lists: RoomListing[][] = [];
    const stop = net.watchRooms((rooms) => lists.push(rooms));
    const red = host(net, HOST, { room: "red" });
    host(net, peerId("host2"), { room: "blue" });
    await settle();
    expect(lists.at(-1)).toEqual([]);
    red.session.publish({ players: 1 });
    red.session.publish({ players: 2 });
    await settle();
    expect(lists.at(-1)).toEqual([{ room: "red", host: HOST, locked: false, info: { players: 2 } }]);
    red.session.close();
    await settle();
    expect(lists.at(-1)).toEqual([]);
    stop();
  });

  test("a password-protected room refuses peers without the matching password and reports locked in the room list", async () => {
    const net = createMemoryTransport();
    const lists: RoomListing[][] = [];
    const stop = net.watchRooms((rooms) => lists.push(rooms));
    const h = host(net, HOST, { room: "vault", password: "secret" });
    h.session.publish({ title: "Vault" });
    await settle();
    expect(lists.at(-1)).toEqual([
      { room: "vault", host: HOST, locked: true, info: { title: "Vault" } },
    ]);

    const wrong = peer(net, ALICE, { room: "vault", password: "nope" });
    const blank = peer(net, BOB, { room: "vault" });
    await settle();
    expect(wrong.session.status).toBe("closed");
    expect(wrong.errors.map((e) => e.code)).toEqual(["wrong-password"]);
    expect(blank.session.status).toBe("closed");
    expect(blank.errors.map((e) => e.code)).toEqual(["wrong-password"]);

    const right = peer(net, peerId("carol"), { room: "vault", password: "secret" });
    await settle();
    expect(right.session.status).toBe("connected");
    expect(connected(h)).toEqual([HOST, peerId("carol")]);
    stop();
  });

  test("a peer waiting in an empty room is rejected when a host arrives with a different password", async () => {
    const net = createMemoryTransport();
    const waiting = peer(net, ALICE, { room: "late-vault", password: "wrong" });
    await settle();
    expect(waiting.session.status).toBe("connecting");
    host(net, HOST, { room: "late-vault", password: "right" });
    await settle();
    expect(waiting.session.status).toBe("closed");
    expect(waiting.errors.map((e) => e.code)).toEqual(["no-host", "wrong-password"]);
  });

  test("taking over a password-protected room requires the same password", async () => {
    const net = createMemoryTransport();
    const h = host(net, HOST, { room: "guarded", password: "secret" });
    await settle();
    const bad = host(net, ALICE, { room: "guarded", takeover: true, password: "wrong" });
    await settle();
    expect(bad.session.status).toBe("closed");
    expect(bad.errors.map((e) => e.code)).toEqual(["wrong-password"]);
    expect(h.session.status).toBe("connected");

    const good = host(net, BOB, { room: "guarded", takeover: true, password: "secret" });
    await settle();
    expect(h.session.status).toBe("closed");
    expect(good.session.status).toBe("connected");
  });

  test("a host or peer calling setName updates the roster across the room", async () => {
    const { h, a, b } = await table();
    a.session.setName("Alicia");
    await settle();
    expect(h.session.peers.find((p) => p.id === ALICE)?.name).toBe("Alicia");
    expect(b.session.peers.find((p) => p.id === ALICE)?.name).toBe("Alicia");
    h.session.setName("Captain");
    await settle();
    expect(a.session.peers.find((p) => p.id === HOST)?.name).toBe("Captain");
    expect(b.session.peers.find((p) => p.id === HOST)?.name).toBe("Captain");
  });
});

describe("the host's state", () => {
  test("a peer holds the host's state after every change, whether it joined before or after it", async () => {
    const net = createMemoryTransport();
    const h = host(net);
    const a = peer(net, ALICE);
    await settle();
    let game: Game = { turn: 1, hands: { alice: [1], bob: [] } };
    h.session.setState(game);
    await settle();
    game = { turn: 2, hands: { ...game.hands, bob: [7, 8] } };
    h.session.setState(game);
    const b = peer(net, BOB);
    await settle();
    game = { ...game, turn: 3 };
    h.session.setState(game);
    await settle();
    expect(a.states).toEqual([
      { turn: 1, hands: { alice: [1], bob: [] } },
      { turn: 2, hands: { alice: [1], bob: [7, 8] } },
      game,
    ]);
    expect(b.states).toEqual([{ turn: 2, hands: { alice: [1], bob: [7, 8] } }, game]);
    expect(b.session.state).toEqual(game);
  });

  test("a peer keeps every part of the state a change did not touch as the object it was", async () => {
    const net = createMemoryTransport();
    const h = host(net);
    const a = peer(net, ALICE);
    await settle();
    const game: Game = { turn: 1, hands: { alice: [1], bob: [2] } };
    h.session.setState(game);
    await settle();
    h.session.setState({ ...game, turn: 2 });
    await settle();
    const [first, second] = a.states as Game[];
    expect(second!.turn).toBe(2);
    expect(second!.hands).toBe(first!.hands);
  });

  test("with a view, each peer is sent its own view of the state and nothing of anyone else's", async () => {
    const net = createMemoryTransport();
    const sent: string[] = [];
    const spy: MemoryTransport = {
      ...net,
      listen: (room, id, handlers, options) =>
        net.listen(
          room,
          id,
          {
            ...handlers,
            link: (link) =>
              handlers.link({
                ...link,
                sendReliable(frame) {
                  sent.push(new TextDecoder().decode(frame));
                  link.sendReliable(frame);
                },
              }),
          },
          options,
        ),
    };
    const h = record(
      createHost<Msg, Cursor, Game, View>({
        selfId: HOST,
        name: "host",
        transport: spy,
        parseMsg,
        parsePresence,
        view: (game, id) => ({ turn: game.turn, hand: game.hands[id] ?? [] }),
      }),
    );
    const a = peer(net, ALICE);
    const b = peer(net, BOB);
    await settle();
    h.session.setState({ turn: 1, hands: { alice: [11], bob: [22] } });
    await settle();
    h.session.setState({ turn: 2, hands: { alice: [11], bob: [22, 33] } });
    await settle();
    expect(a.states).toEqual([
      { turn: 1, hand: [11] },
      { turn: 2, hand: [11] },
    ]);
    expect(b.states).toEqual([
      { turn: 1, hand: [22] },
      { turn: 2, hand: [22, 33] },
    ]);
    expect(sent.some((frame) => frame.includes("hands"))).toBe(false);
  });
});

describe("removing a player", () => {
  test("a removed player's session ends with the host's reason, and it leaves everyone's roster", async () => {
    const { h, a, b } = await table();
    h.session.remove(ALICE, "The table is full");
    await settle();
    expect(a.session.status).toBe("closed");
    expect(a.errors.map((e) => [e.code, e.message])).toEqual([["removed", "The table is full"]]);
    expect(h.session.peers.map((p) => p.id)).toEqual([HOST, BOB]);
    expect(b.session.peers.map((p) => p.id)).toEqual([HOST, BOB]);
  });
});

describe("a room that elects its host", () => {
  type Elected = Recorded<RoomSession<Msg, Cursor, any>> & { roles: string[] };

  function enter(
    net: MemoryTransport,
    id: PeerId,
    create = true,
    resume?: { state: unknown; version: number },
  ): Elected {
    const session = joinRoom<Msg, Cursor, any>({
      selfId: id,
      name: `${id} name`,
      transport: net,
      room: "elected",
      parseMsg,
      parsePresence,
      create,
      ...(resume && { resume }),
    });
    const roles: string[] = [];
    session.on("role", (role) => roles.push(role));
    return { ...record(session), roles };
  }

  test("the first player into a room hosts it, and everyone after joins that host", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE);
    await settle();
    const b = enter(net, BOB);
    await settle();
    expect([a.session.role, b.session.role]).toEqual(["host", "peer"]);
    expect(connected(a)).toEqual([ALICE, BOB]);
    expect(connected(b)).toEqual([ALICE, BOB]);
    expect(a.errors).toEqual([]);
  });

  test("of two players who enter an empty room at once, one hosts and the other joins it", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE);
    const b = enter(net, BOB);
    await settle();
    expect([a.session.role, b.session.role].sort()).toEqual(["host", "peer"]);
    expect(connected(a).toSorted()).toEqual([ALICE, BOB]);
    expect(connected(b).toSorted()).toEqual([ALICE, BOB]);
    expect([...a.errors, ...b.errors]).toEqual([]);
  });

  test("when the host leaves, the next player in its roster hosts the room from the state it held, and the rest follow", async () => {
    const net = createMemoryTransport();
    const h = enter(net, HOST);
    await settle();
    const a = enter(net, ALICE);
    await settle();
    const b = enter(net, BOB);
    await settle();
    h.session.setState({ turn: 7 });
    await settle();
    h.session.close();
    await settle();
    expect([a.session.role, b.session.role]).toEqual(["host", "peer"]);
    expect(a.roles).toEqual(["host"]);
    expect(connected(b)).toEqual([ALICE, BOB]);
    a.session.setState({ turn: 8 });
    await settle();
    expect(b.states).toEqual([{ turn: 7 }, { turn: 7 }, { turn: 8 }]);
    expect(b.session.state).toEqual({ turn: 8 });
  });

  test("a player who may not start a room waits in an empty one and is told nobody hosts it", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE, false);
    await settle();
    expect(a.session.role).toBe("peer");
    expect(a.session.status).toBe("connecting");
    expect(a.errors.map((e) => e.code)).toEqual(["no-host"]);
    const b = enter(net, BOB);
    await settle();
    expect(b.session.role).toBe("host");
    expect(a.session.status).toBe("connected");
  });

  test("a player alone in its room hosts it from the state it kept, and whoever joins holds that state", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE, true, { state: { turn: 4 }, version: 4 });
    await settle();
    expect(a.session.role).toBe("host");
    expect(a.session.state).toEqual({ turn: 4 });
    const b = enter(net, BOB);
    await settle();
    expect(b.states).toEqual([{ turn: 4 }]);
    a.session.setState({ turn: 5 });
    await settle();
    expect(b.session.state).toEqual({ turn: 5 });
    expect(b.session.version).toBe(5);
  });

  test("a host takes a newer state from a player who joins holding one, and the whole room goes on from it", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE, true, { state: { turn: 5 }, version: 5 });
    await settle();
    const c = enter(net, peerId("carol"));
    await settle();
    expect(c.session.state).toEqual({ turn: 5 });
    const b = enter(net, BOB, true, { state: { turn: 15 }, version: 15 });
    await settle();
    expect(a.session.role).toBe("host");
    expect(a.states).toEqual([{ turn: 15 }]);
    expect([a, b, c].map((r) => r.session.state)).toEqual([{ turn: 15 }, { turn: 15 }, { turn: 15 }]);
    a.session.setState({ turn: 16 });
    await settle();
    expect([b, c].map((r) => [r.session.state, r.session.version])).toEqual([
      [{ turn: 16 }, 16],
      [{ turn: 16 }, 16],
    ]);
  });

  test("a player who joins holding an older state than the host's is brought up to the host's", async () => {
    const net = createMemoryTransport();
    const a = enter(net, ALICE, true, { state: { turn: 9 }, version: 9 });
    await settle();
    const b = enter(net, BOB, true, { state: { turn: 3 }, version: 3 });
    await settle();
    expect(a.states).toEqual([]);
    expect(b.session.state).toEqual({ turn: 9 });
  });

  test("only the room's host sets its state", async () => {
    const net = createMemoryTransport();
    enter(net, ALICE);
    await settle();
    const b = enter(net, BOB);
    await settle();
    expect(() => b.session.setState({ turn: 1 })).toThrow("Only the room's host");
  });

  test("an elected room preserves its password across host failover", async () => {
    const net = createMemoryTransport();
    const opts = {
      transport: net,
      room: "secret-elected",
      password: "pass",
      parseMsg,
      parsePresence,
    };
    const a = record(joinRoom<Msg, Cursor, any>({ ...opts, selfId: ALICE, name: "Alice" }));
    await settle();
    const b = record(joinRoom<Msg, Cursor, any>({ ...opts, selfId: BOB, name: "Bob" }));
    await settle();
    a.session.close();
    await settle();
    expect(b.session.role).toBe("host");

    const intruder = record(
      joinRoom<Msg, Cursor, any>({
        ...opts,
        password: "nope",
        selfId: peerId("carol"),
        name: "Carol",
        create: false,
      }),
    );
    await settle();
    expect(intruder.session.status).toBe("closed");
    expect(intruder.errors.map((e) => e.code)).toEqual(["wrong-password"]);
  });
});
