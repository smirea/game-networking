#!/usr/bin/env bun
import { chromium, type Page } from "playwright";
import type { Demo, Game } from "../example/demo/main.ts";
import { startStack } from "./stack.ts";

/*
 * The check for the whole package: real browsers over real WebRTC, introduced by the example Worker under
 * `wrangler dev`. It walks two rooms through everything a game does with a session and stops at the first thing
 * that does not hold. Run it after changing anything under `src`.
 *
 *   ./scripts/netcheck.ts
 */

declare const demo: Demo;

const stack = await startStack();
const browser = await chromium.launch();

type Tab = { id: string; page: Page; offline(off: boolean): Promise<void>; close(): Promise<void> };
type Player = { id: string; room: string } & Record<string, string>;

async function open(player: Player): Promise<Tab> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    console.error(`${player.id}: page error: ${error.message}`);
    process.exitCode = 1;
  });
  await page.goto(stack.demoUrl({ name: player.id, ...player }));
  return {
    id: player.id,
    page,
    offline: (off) => context.setOffline(off),
    close: () => context.close(),
  };
}

async function until(tab: Tab, what: string, test: (arg: string) => boolean, arg = "") {
  await tab.page.waitForFunction(test, arg, { timeout: 20_000 }).catch(async () => {
    const state = await tab.page.evaluate(() => {
      const { received, games, ...rest } = demo.state;
      return JSON.stringify({ ...rest, received: received.length, games: games.length });
    });
    throw new Error(`${tab.id}: timed out waiting until ${what}. It holds ${state}`);
  });
}

const connected = (tab: Tab, ids: string[]) =>
  until(
    tab,
    `${ids.join(", ")} are connected`,
    (want) =>
      demo.state.status === "connected" &&
      demo.state.peers
        .filter((peer) => peer.connected)
        .map((peer) => peer.id)
        .sort()
        .join() === want,
    [...ids].sort().join(),
  );

const holds = (tab: Tab, game: unknown) =>
  until(
    tab,
    `it holds ${JSON.stringify(game)}`,
    (want) => JSON.stringify(demo.state.game) === want,
    JSON.stringify(game),
  );

const failed = (tab: Tab, code: string) =>
  until(
    tab,
    `its session ends as ${code}`,
    (want) => demo.state.status === "closed" && demo.state.errors.at(-1)?.code === want,
    code,
  );

const listed = (tab: Tab, rooms: unknown[]) =>
  until(
    tab,
    `the room list is ${JSON.stringify(rooms)}`,
    (want) => JSON.stringify(demo.state.rooms) === want,
    JSON.stringify(rooms),
  );

let steps = 0;
async function step(name: string, run: () => Promise<void>) {
  const started = performance.now();
  await run();
  console.log(`✓ ${name} (${Math.round(performance.now() - started)} ms)`);
  steps++;
}

const range = (count: number) => [...Array(count).keys()];

try {
  let host = await open({ role: "host", id: "host", room: "red" });
  let alice = await open({ role: "peer", id: "alice", room: "red" });
  const bob = await open({ role: "peer", id: "bob", room: "red" });
  const blueHost = await open({ role: "host", id: "blue-host", room: "blue", view: "1" });
  const carol = await open({ role: "peer", id: "carol", room: "blue" });

  await step("players meet in the room they named, and nowhere else", async () => {
    for (const tab of [host, alice, bob]) await connected(tab, ["host", "alice", "bob"]);
    for (const tab of [blueHost, carol]) await connected(tab, ["blue-host", "carol"]);
  });

  await step("messages arrive once and in order, both ways, and never in another room", async () => {
    await host.page.evaluate(() => demo.sendSeq(300));
    await alice.page.evaluate(() => demo.sendSeq(300));
    await blueHost.page.evaluate(() => demo.sendSeq(5));
    const all = range(300).join();
    for (const tab of [alice, bob])
      await until(tab, "300 messages from host", (want) => demo.seqFrom("host").join() === want, all);
    await until(host, "300 messages from alice", (want) => demo.seqFrom("alice").join() === want, all);
    await until(carol, "5 messages from blue-host", () => demo.seqFrom("blue-host").length === 5);
    const strays = await bob.page.evaluate(
      () => demo.seqFrom("blue-host").length + demo.seqFrom("alice").length,
    );
    if (strays) throw new Error(`bob received ${strays} messages that were not sent to him`);
  });

  await step("a 600 KB message arrives whole, to one peer and to the host", async () => {
    await host.page.evaluate(() => demo.sendBlob(600_000, 7, "bob"));
    await alice.page.evaluate(() => demo.sendBlob(600_000, 9));
    await until(bob, "the blob from host", () => demo.hasBlob(600_000, 7, "host"));
    await until(host, "the blob from alice", () => demo.hasBlob(600_000, 9, "alice"));
    if (await alice.page.evaluate(() => demo.state.received.some((r) => r.msg.kind === "blob")))
      throw new Error("alice received a blob sent to bob alone");
  });

  let game: Game = { turn: 1, hands: { alice: [1], bob: [2] }, deck: range(40) };
  const play = async (tab: Tab, next: Game) => {
    game = next;
    await tab.page.evaluate((value) => demo.setGame(value), game);
  };

  await step("every peer holds the host's state after each change", async () => {
    await play(host, game);
    for (const tab of [alice, bob]) await holds(tab, game);
    for (let turn = 2; turn <= 30; turn++)
      await play(host, {
        turn,
        hands: { ...game.hands, alice: [...game.hands.alice!, turn] },
        deck: game.deck.slice(1),
      });
    for (const tab of [alice, bob]) await holds(tab, game);
    const arrived = await bob.page.evaluate(() => demo.state.games.length);
    if (arrived !== 30) throw new Error(`bob saw ${arrived} states of 30`);
  });

  await step("with a view, a peer is sent its own hand and nothing else of the game", async () => {
    const hidden: Game = { turn: 1, hands: { carol: [5, 6], "blue-host": [7] }, deck: [99, 98] };
    await blueHost.page.evaluate((value) => demo.setGame(value), hidden);
    await holds(carol, { turn: 1, hand: [5, 6] });
    await blueHost.page.evaluate(
      (value) => demo.setGame({ ...value, turn: 2, deck: [98] }),
      hidden,
    );
    await holds(carol, { turn: 2, hand: [5, 6] });
  });

  await step("a pointer moved in one browser shows in the others", async () => {
    await alice.page.mouse.move(120, 90);
    await alice.page.mouse.move(321, 123, { steps: 20 });
    for (const tab of [host, bob])
      await until(
        tab,
        "alice's pointer is at 321, 123",
        () => demo.state.cursors["alice"]?.x === 321 && demo.state.cursors["alice"]?.y === 123,
      );
  });

  const red = { room: "red", host: "host", locked: false, info: { title: "Red table", players: 3 } };
  await step("the room list shows the rooms whose host published them", async () => {
    await listed(carol, []);
    await host.page.evaluate((info) => demo.publish(info), red.info);
    await listed(carol, [red]);
    await blueHost.page.evaluate(() => demo.publish({ title: "Blue" }));
    await listed(alice, [
      { room: "blue", host: "blue-host", locked: false, info: { title: "Blue" } },
      red,
    ]);
    await blueHost.page.evaluate(() => demo.publish(null));
    await listed(alice, [red]);
  });

  await step("a password-protected room reports locked, turns away wrong passwords, and admits matching peers", async () => {
    const lockHost = await open({ role: "host", id: "lock-host", room: "vault", password: "opensesame" });
    await until(lockHost, "vault host connected", () => demo.state.status === "connected");
    await lockHost.page.evaluate(() => demo.publish({ title: "Vault" }));
    await listed(carol, [
      red,
      { room: "vault", host: "lock-host", locked: true, info: { title: "Vault" } },
    ]);
    const intruder = await open({ role: "peer", id: "intruder", room: "vault", password: "wrong" });
    await failed(intruder, "wrong-password");
    await intruder.close();
    const blank = await open({ role: "peer", id: "blank", room: "vault" });
    await failed(blank, "wrong-password");
    await blank.close();
    const badTaker = await open({
      role: "host",
      id: "bad-taker",
      room: "vault",
      takeover: "1",
      password: "wrong",
    });
    await failed(badTaker, "wrong-password");
    await badTaker.close();
    const guest = await open({ role: "peer", id: "guest", room: "vault", password: "opensesame" });
    await connected(guest, ["lock-host", "guest"]);
    await guest.page.evaluate(() => demo.setName("Guest Renamed"));
    await until(
      lockHost,
      "guest rename reaches host",
      () => demo.state.peers.find((peer) => peer.id === "guest")?.name === "Guest Renamed",
    );
    await lockHost.page.evaluate(() => demo.setName("Vault Keeper"));
    await until(
      guest,
      "host rename reaches peer",
      () => demo.state.peers.find((peer) => peer.id === "lock-host")?.name === "Vault Keeper",
    );
    await guest.close();
    await lockHost.close();
    await listed(carol, [red]);
  });

  await step("a second host, the host's own second tab and a wrong secret are all turned away", async () => {
    const second = await open({ role: "host", id: "intruder", room: "red" });
    await failed(second, "host-taken");
    await second.close();
    const twin = await open({ role: "peer", id: "host", room: "red" });
    await failed(twin, "replaced");
    await twin.close();
    const stranger = await open({ role: "peer", id: "stranger", room: "red", secret: "wrong" });
    await failed(stranger, "unauthorized");
    await stranger.close();
    await connected(host, ["host", "alice", "bob"]);
  });

  await step("a peer in a room nobody hosts is told, and connects when a host comes", async () => {
    const early = await open({ role: "peer", id: "early", room: "green" });
    await until(early, "it is told nobody hosts", () =>
      demo.state.errors.some((error) => error.code === "no-host"),
    );
    const late = await open({ role: "host", id: "late", room: "green" });
    await connected(early, ["early", "late"]);
    await early.close();
    await late.close();
  });

  await step("a peer that reloads comes back as the same player, holding the state", async () => {
    const rosterOf = () => host.page.evaluate(() => demo.state.peers.map((peer) => peer.id).join());
    const before = await rosterOf();
    await alice.page.reload();
    await connected(alice, ["host", "alice", "bob"]);
    await holds(alice, game);
    const roster = await rosterOf();
    if (roster !== before) throw new Error(`the roster was ${before} and is ${roster}`);
    await play(host, { ...game, turn: 31 });
    await holds(alice, game);
  });

  await step("the signaling Worker restarts: the game goes on, and the room is listed again", async () => {
    await stack.restartSignal();
    await play(host, { ...game, turn: 32 });
    for (const tab of [alice, bob]) await holds(tab, game);
    await listed(carol, [red]);
    const fresh = await open({ role: "peer", id: "dave", room: "red" });
    await connected(fresh, ["host", "alice", "bob", "dave"]);
    await holds(fresh, game);
    await fresh.close();
    await until(host, "dave is seen to be gone", () =>
      demo.state.peers.some((peer) => peer.id === "dave" && !peer.connected),
    );
  });

  await step("a player the host removes is told why and leaves everyone's roster", async () => {
    await host.page.evaluate(() => {
      demo.remove("dave");
      demo.remove("bob", "The table is full");
    });
    await failed(bob, "removed");
    const reason = await bob.page.evaluate(() => demo.state.errors.at(-1)?.message);
    if (reason !== "The table is full") throw new Error(`bob was told ${reason}`);
    for (const tab of [host, alice]) await connected(tab, ["host", "alice"]);
    const roster = await alice.page.evaluate(() => demo.state.peers.map((peer) => peer.id).join());
    if (roster !== "host,alice") throw new Error(`alice's roster is ${roster}`);
  });

  await step("a host that reloads gets its peers back, and its room leaves the list until it publishes", async () => {
    await host.page.reload();
    await listed(carol, []);
    await connected(host, ["host", "alice"]);
    await connected(alice, ["host", "alice"]);
    await play(host, { ...game, turn: 40 });
    await holds(alice, game);
  });

  await step("another browser takes the room over, and the peers follow it", async () => {
    const taker = await open({ role: "host", id: "taker", room: "red", takeover: "1" });
    await failed(host, "replaced");
    await connected(taker, ["taker", "alice"]);
    await connected(alice, ["taker", "alice"]);
    game = { ...game, turn: 41 };
    await taker.page.evaluate((value) => demo.setGame(value), game);
    await holds(alice, game);
    await host.close();
    host = taker;
  });

  await step("a host that took a room over does not take it again when its signaling returns", async () => {
    // Offline alone leaves an open socket open, so the Worker is restarted to close it while the host cannot return.
    await host.offline(true);
    await stack.restartSignal();
    await until(host, "it lost the signaling Worker", () => demo.state.status === "reconnecting");
    const rival = await open({ role: "host", id: "rival", room: "red" });
    await until(rival, "it hosts the room", () => demo.state.status === "connected");
    await host.offline(false);
    await failed(host, "host-taken");
    await connected(rival, ["rival", "alice"]);
    await connected(alice, ["rival", "alice"]);
    await host.close();
    host = rival;
  });

  await step("a host that leaves frees its room for the next one", async () => {
    await host.page.evaluate(() => demo.close());
    await until(alice, "it lost the host", () => demo.state.status === "reconnecting");
    const next = await open({ role: "host", id: "next", room: "red" });
    await connected(next, ["next", "alice"]);
    await connected(alice, ["next", "alice"]);
  });

  // A room that elects its host: everyone enters the same way.
  const enter = (id: string, extra: Record<string, string> = {}) =>
    open({ id, room: "gold", elect: "1", ...extra });
  const hosts = (tab: Tab) =>
    until(
      tab,
      "it hosts the room",
      () => demo.state.role === "host" && demo.state.status === "connected",
    );
  const lineOf = (tab: Tab) =>
    tab.page.evaluate(() =>
      demo.state.peers.filter((peer) => peer.connected && peer.id !== demo.state.selfId).map((peer) => peer.id),
    );

  let gold: Game = { turn: 1, hands: { e1: [1], e2: [2] }, deck: range(10) };
  const e1 = await enter("e1");
  await step("the first browser into an elected room hosts it, and the rest join it", async () => {
    await hosts(e1);
    await e1.page.evaluate((value) => demo.setGame(value), gold);
  });
  let e2 = await enter("e2");
  const e3 = await enter("e3");
  await step("everyone in an elected room holds the host's state", async () => {
    for (const tab of [e1, e2, e3]) await connected(tab, ["e1", "e2", "e3"]);
    for (const tab of [e2, e3]) await holds(tab, gold);
    if ((await e2.page.evaluate(() => demo.state.role)) !== "peer") throw new Error("e2 hosts too");
  });

  await step("the host's browser is killed: the next in line hosts from the state it held, and the rest follow", async () => {
    await e1.close();
    await hosts(e2);
    await connected(e3, ["e2", "e3"]);
    gold = { ...gold, turn: 2 };
    await e2.page.evaluate((value) => demo.setGame(value), gold);
    await holds(e3, gold);
  });

  await step("the host reloads: the room has a new host before the page is back, and it returns as a peer", async () => {
    await e2.page.reload();
    await hosts(e3);
    await connected(e2, ["e2", "e3"]);
    await holds(e2, gold);
    const role = await e2.page.evaluate(() => demo.state.role);
    if (role !== "peer") throw new Error(`the reloaded host is the ${role}`);
  });

  await step("the host and the next in line go together: the one after hosts", async () => {
    const e4 = await enter("e4");
    const e5 = await enter("e5");
    for (const tab of [e2, e3, e4, e5]) await connected(tab, ["e2", "e3", "e4", "e5"]);
    const line = await lineOf(e3);
    const tabs: Record<string, Tab> = { e2, e4, e5 };
    const [next, heir, last] = line.map((id) => tabs[id]!);
    await Promise.all([e3.close(), next!.close()]);
    await hosts(heir!);
    await connected(last!, [heir!.id, last!.id]);
    await holds(last!, gold);
    e2 = heir!;
  });

  await step("a host takes a newer state from a browser that joins holding one", async () => {
    const stale = await open({ id: "stale", room: "silver", elect: "1", resume: "5" });
    await hosts(stale);
    await holds(stale, { turn: 5, hands: {}, deck: [] });
    const fresh = await open({ id: "fresh", room: "silver", elect: "1", resume: "15" });
    for (const tab of [stale, fresh]) {
      await connected(tab, ["stale", "fresh"]);
      await holds(tab, { turn: 15, hands: {}, deck: [] });
    }
    await stale.page.evaluate(() => demo.setGame({ turn: 16, hands: {}, deck: [] }));
    await holds(fresh, { turn: 16, hands: {}, deck: [] });
    await stale.close();
    await fresh.close();
  });

  await step("a browser that may not start a room waits in an empty one", async () => {
    const guest = await open({ id: "guest", room: "nowhere", elect: "1", nocreate: "1" });
    await until(guest, "it is told nobody hosts", () =>
      demo.state.errors.some((error) => error.code === "no-host"),
    );
    const role = await guest.page.evaluate(() => `${demo.state.role} ${demo.state.status}`);
    if (role !== "peer connecting") throw new Error(`the guest is ${role}`);
    await guest.close();
  });

  await step("every browser reports a finished game under its shared id and the server keeps one copy", async () => {
    const r1 = await open({ id: "rep1", room: "bronze", elect: "1", report: "1" });
    await hosts(r1);
    const r2 = await open({ id: "rep2", room: "bronze", elect: "1", report: "1" });
    for (const tab of [r1, r2]) await connected(tab, ["rep1", "rep2"]);

    const gameId = await r1.page.evaluate(() => {
      const id = demo.createGameId("bronze");
      demo.setGame({ turn: 9, hands: {}, deck: [], gameId: id, over: true });
      return id;
    });
    for (const tab of [r1, r2]) {
      await until(tab, "outbox to flush", () => demo.pendingReports() === 0);
    }
    for (let tries = 0; tries < 40 && stack.reportCalls < 2; tries++) await Bun.sleep(50);
    if (stack.reportCalls < 2) throw new Error(`expected both browsers to report, got ${stack.reportCalls} calls`);
    if (stack.reports.size !== 1 || JSON.stringify(stack.reports.get(gameId)) !== JSON.stringify({ turn: 9 })) {
      throw new Error(`unexpected stored reports: ${JSON.stringify([...stack.reports.entries()])}`);
    }
    await r1.close();
    await r2.close();
  });

  await step("a finished game queued while the server is down survives a reload and flushes on recovery", async () => {
    stack.setReportsDown(true);
    const solo = await open({ id: "outbox", room: "copper", elect: "1", report: "1" });
    await hosts(solo);
    const gameId = await solo.page.evaluate(() => {
      const id = demo.createGameId("copper");
      demo.setGame({ turn: 12, hands: {}, deck: [], gameId: id, over: true });
      return id;
    });
    await until(solo, "report queued in outbox", () => demo.pendingReports() === 1);
    if (stack.reports.has(gameId)) throw new Error("report should not be stored while server is down");

    await solo.page.reload();
    await hosts(solo);
    await until(solo, "queued report survives reload", () => demo.pendingReports() === 1);

    stack.setReportsDown(false);
    await until(solo, "queued report flushes after recovery", () => demo.pendingReports() === 0);
    if (JSON.stringify(stack.reports.get(gameId)) !== JSON.stringify({ turn: 12 })) {
      throw new Error(`expected recovered report ${gameId}, got ${JSON.stringify([...stack.reports.entries()])}`);
    }
    await solo.close();
  });

  console.log(`\n${steps} checks held.`);
} catch (error) {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  await stack.stop();
}
