# game-networking

Peer-to-peer networking for small browser games played among friends. One player hosts a room and owns the game state. Every other player connects straight to the host over WebRTC data channels, and the host relays what players need to see of each other. A signaling relay on Cloudflare Workers or Bun introduces players when they connect or reconnect and keeps the room list. Game traffic never touches it.

It is for trusted groups: nothing stops a player from reading what their browser is sent or from claiming another player's id. A game with hidden information sends each player only their own view, and everything else is the game's own business.

```sh
bun add @stefan.inc/game-networking
```

The package ships TypeScript source with no build step and has no dependencies. A game's bundler compiles it, and its `tsconfig.json` needs `allowImportingTsExtensions`, since the compiler checks the source it imports.

## Use it

```ts
import { createHost, createWebRtcTransport, joinHost, peerId } from "@stefan.inc/game-networking";

const transport = createWebRtcTransport({ signalUrl: "https://game.example.com/signal", secret });
const options = {
  selfId: peerId(localStorage.playerId), // persist it so a reload rejoins as the same player
  name: "Ada",
  transport,
  room: "KQXM", // leave it out for a game with one table
  parseMsg: (raw: unknown) => GameMsg.parse(raw), // throw on bad input
  parsePresence: (raw: unknown) => Cursor.parse(raw),
};

// The host owns the state. Every peer mirrors it.
const host = createHost<GameMsg, Cursor, GameState>(options);
actor.subscribe((snapshot) => host.setState(snapshot.context));
host.on("message", (msg, from) => actor.send({ ...msg, from }));

// A peer holds what the host sends and sends commands.
const session = joinHost<GameMsg, Cursor, GameState>(options);
session.on("state", (state) => render(state));
session.on("status", (status) => setOnline(status === "connected"));
session.on("error", (error) => console.warn(error.code, error.message));
button.onclick = () => session.send({ type: "play", card });

// Both: cursors on the lossy lane, and the roster.
session.on("peers", (peers) => renderPlayers(peers));
session.on("presence", (cursor, from) => drawCursor(from, cursor));
window.addEventListener("pointermove", (e) => session.sendPresence({ x: e.clientX, y: e.clientY }));
```

Each connection has two lanes:

- A reliable, ordered lane for the state and for messages (`send`). Anything of any size is split into 16 KiB frames and put back together on arrival.
- A lossy, unordered lane for cursors (`sendPresence`). It sends only the newest value, at most `presenceHz` times a second, and drops a value instead of queueing it when the lane is backed up.

## State

`host.setState(state)` is how a game stays in step. A peer is sent the whole state when it connects or reconnects, and after that only what each change touched, in order with the messages sent around it. On the peer, a change keeps every untouched part of the state as the object it was, frozen, so a UI redraws only what moved.

- The state is plain JSON, and a state given to `setState` is never changed afterwards. Pass a new value that shares what did not change, as an immer or reducer state does.
- `diff`, `applyPatches` and `frozen` are exported for a game that records its own changes.
- A game that sends something else alongside the state, such as an animation cue or a rejection, sends it with `send` after `setState`. It arrives after the state it belongs to.

### Hidden information

Give the host a `view` and each peer is sent only that:

```ts
const host = createHost<GameMsg, Cursor, GameState, PlayerView>({
  ...options,
  view: (state, peer) => ({ board: state.board, hand: state.hands[peer], deck: state.deck.length }),
});
const session = joinHost<GameMsg, Cursor, PlayerView>(options);
```

`view` runs for every peer on every change, so return the same object for a part that did not change (`state.board` above). The host's own browser holds the whole state: it calls `view(state, host.selfId)` itself to draw its own player's screen.

## Rooms

A transport is a whole deployment and a session is one room in it. Rooms are independent: each has its own host, roster and state.

- `createRoomCode()` makes a code of four capital letters, without I and O; `createRoomCode(6)` makes a longer one. Nothing reserves a code. A host that gets `host-taken` makes another.
- A room exists while someone hosts it. A peer that joins a room nobody hosts gets a `no-host` error and goes on waiting, so a lobby can say "no game in room KQXM" or "waiting for the host".
- `host.publish(info)` puts the room on the room list with any JSON the game wants to show (a title, the players, the phase), and `host.publish(null)` takes it off. `transport.watchRooms((rooms) => ...)` gives a lobby the list, now and after every change; each listing includes `locked: boolean` when the host set a room `password`. A room nobody published is joined by its name alone.
- `password` on `createHost`, `joinHost`, or `joinRoom` protects an individual room with a player-chosen password (room-scoped SHA-256 hashed client-side and checked ephemerally by `SignalHub`, storing nothing). A peer with a wrong or missing password ends with a fatal `wrong-password` error before any WebRTC exchange begins.
- `session.setName(name)` updates this player's display name on the roster for everyone in the room.
- `host.remove(peer, reason)` takes a player out of the room. Their session ends with a `removed` error carrying the reason, and they leave the roster. It is also how a game enforces a full table or a closed lobby, and how the host forgets a player who is gone for good.

### When the host leaves

With `createHost` and `joinHost` the roles are fixed. The game lives in the host's browser, so it pauses while the host is away. Peers keep retrying and reconnect when the host is back; a host that reloads restores its own state (from `localStorage`, say) and calls `setState` again. That suits a game whose host owns something the others do not, such as a saved campaign.

- Any peer can still carry on by hand: close its session and `createHost` in the same room with the state it holds. The Worker lets one client host a room at a time, so if two try, one gets `host-taken`, and the other peers follow whoever hosts.
- `takeover: true` hosts a room even while another client holds it, which ends that client's session as `replaced` (it applies when the session starts, not each time its signaling reconnects).
- A host that went silent without closing (a sleeping laptop) stops holding its room after two and a half minutes.

### A room that elects its host

`joinRoom` is for a game where nobody in particular is the host. Everyone enters the room the same way, and the room keeps a host for as long as anyone is in it:

```ts
import { joinRoom } from "@stefan.inc/game-networking";

const session = joinRoom<GameMsg, Cursor, GameState>(options);
session.on("role", (role) => setHosting(role === "host"));
session.on("state", (state) => render(state));
session.on("message", (msg, from) => {
  // Peers send commands, which reach whoever hosts. The host answers with the next state.
  if (session.role === "host") session.setState(reduce(session.state, msg, from));
});
```

- The first player into a room hosts it. `create: false` is for joining by a code someone typed: that player waits for a host (and gets `no-host`) instead of starting a room on a wrong code.
- When the room loses its host, the player who stood next in the host's roster hosts it, from the state it held as a peer, and everyone else follows. A host that closes or reloads its page is replaced in a fraction of a second and comes back as a peer. One whose browser dies takes about five seconds to be missed. One that goes silent holds the room until the Worker gives it up, as above.
- If the next in line is gone too, the one after takes over three seconds later, and so on down the roster. The Worker lets exactly one claim win, so two players never host one room.
- `session.role` and the `role` event say whether this browser hosts right now. `setState`, `remove` and `publish` throw on a peer. A game that lists its room calls `publish` again when it becomes the host.
- Every player must hold the whole state to be able to host, so such a room takes no `view`: the game hides what it must in its own UI. And a room is either elected or fixed: every player in it uses `joinRoom`, or none does.
- The room goes on from the newest state anyone in it holds. A new host starts from the state it held as a peer, and takes a newer one from any player who joins holding it: `session.version` counts the changes a state has been through, across every host the room has had, and the highest wins. When that happens the host gets a `state` event, the only time a host does.
- Nothing outside the players' browsers keeps the game, so a game stores `session.state` and `session.version` as they change and hands them back as `resume` after a reload. A player alone in a room then hosts it again from where it was, and a room that everyone left at once (phones locking) comes back at its newest state whoever returns first.

```ts
const session = joinRoom<GameMsg, Cursor, GameState>({ ...options, resume: stored(room) });
const keep = () => store(room, { state: session.state, version: session.version });
session.on("state", keep); // and after every `setState`
```

## Finished-game reporting

In a peer-to-peer game the server never sees moves, so the browsers themselves log a finished game:

1. Generate a shared id with `createGameId(room)` when a game starts and keep it in the room's state.
2. Create one `createGameReporter` per browser (backed by storage) and pass `report: reporter.observe((state) => ...)` to `joinRoom`, `createHost`, or `joinHost`.
3. Every browser queues the finished game in storage before sending `PUT <url>/<id>`, skips ids it already queued or delivered, retries across reloads and `online` events on transient failures, and drops permanent `4xx` rejections.
4. On the server (Cloudflare Worker or Bun), mount `handleGameReport(request, { parse, save })` with an idempotent `save` (such as `INSERT ... ON CONFLICT DO NOTHING` on `id`), so whichever player delivers it first wins and the rest are silent no-ops.

```ts
import { createGameId, createGameReporter, joinRoom } from "@stefan.inc/game-networking";

const reporter = createGameReporter<GameHistoryEntry>({ url: "/api/games" });
const session = joinRoom<GameMsg, null, RoomState>({
  ...options,
  report: reporter.observe((state) =>
    state.gameId && state.over ? { id: state.gameId, entry: summarize(state) } : null,
  ),
});
```

```ts
import { handleGameReport } from "@stefan.inc/game-networking/worker";

const reported = await handleGameReport(request, {
  parse: (raw, id) => parseHistoryEntry(raw, id),
  save: (id, entry) => db.insert(games).values({ id, entry: JSON.stringify(entry) }).onConflictDoNothing(),
});
if (reported) return reported;
```

## Behavior

- `peers` carries the full roster, host included, in the same order on every client. A player who drops stays in the list with `connected: false` until the host removes them.
- A peer that loses the host goes to `reconnecting`, tries again at once and then with backoff, until `close()`. A host that dies without closing is noticed in about 6 seconds, which is Chrome's ICE consent timeout plus the reconnect.
- `send` from a peer always goes to the host. It returns false when the link is down and the message was dropped, so disable game actions unless `status` is `connected`.
- Every value from the wire passes through `parseMsg`, `parsePresence` or `parseState` (a whole state only; the changes after it are applied as sent). A value that fails is dropped and reported as an `error` event with code `invalid-message`, `invalid-presence` or `invalid-state`.
- These `error` codes are fatal and close the session: `unauthorized` (wrong secret), `wrong-password` (wrong room password), `host-taken` (another client hosts the room), `replaced` and `removed`.
- One tab per player in a room. The same `selfId` connecting from a newer tab ends the older tab's session as `replaced`. The exception is a tab that joins the room its own player hosts: closing the host would end the game, so the newcomer is the one turned away.
- Bad options throw from `createHost`, `joinHost` and `createWebRtcTransport`, not at the first send.

Tests and solo play use `createMemoryTransport()` instead of WebRTC. One instance stands in for the whole network, rooms and room list included: pass it to the host and every peer. `drop(id)` cuts a player's link and `setCongested(id, true)` backs up their lossy lane.

## Signaling from Bun

When a single Bun server hosts the game, mount one relay for all its rooms. The browser uses the same `signalUrl` as with the Worker.

```ts
import { createBunSignal, type BunSignalData } from "@stefan.inc/game-networking/bun";

const signal = createBunSignal({ open: true });
Bun.serve<BunSignalData>({
  websocket: signal.websocket,
  fetch(request, server) {
    if (new URL(request.url).pathname === "/signal") return signal.fetch(request, server);
    return new Response("Not found", { status: 404 });
  },
});
```

Choose `{ open: true }` for an open group or `{ secret }` for a deployment requiring a shared passphrase. Per-room passwords work in either case. Every connection for a room must reach the same process. The room list lives in memory and hosts republish when the relay restarts. This adapter supplies no TURN credentials. Use the Worker below if players need relayed connections.

## The signaling Worker

Mount the handler in the game's own Worker, on the path the game uses as `signalUrl`:

```ts
import { handleSignal, SignalHub } from "@stefan.inc/game-networking/worker";

export { SignalHub };

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname === "/signal") return handleSignal(request, env);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
```

```jsonc
// wrangler.jsonc
{
  "compatibility_date": "2026-11-15", // 2026-04-07 or later
  "durable_objects": { "bindings": [{ "name": "SIGNAL_HUB", "class_name": "SignalHub" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["SignalHub"] }],
}
```

- `SIGNAL_SECRET` is the passphrase every client sends (`wrangler secret put SIGNAL_SECRET`). Without it every connection fails, unless the handler is mounted as `handleSignal(request, env, { open: true })`, where knowing a room's name is all it takes to join. The secret travels in the WebSocket URL, because browsers cannot set headers on a WebSocket, so anyone who can read the Worker's logs can see it.
- `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` are an optional [Cloudflare TURN key](https://developers.cloudflare.com/realtime/turn/). With one, the Worker hands each browser relay servers for players whom no direct connection reaches. Without one, players connect directly or not at all, which works on most home networks.
- One Durable Object holds every room of the deployment and stores nothing. The free Workers plan covers it: a connection takes about six signaling messages, an idle hibernating WebSocket costs nothing, and the keepalive every 30 seconds is answered without waking the object.

`example/` is a Worker that does only this, with the demo page that the checks drive.

## What it does not do

- Run a game with nobody's browser open. A game that must go on unattended, or keep history across groups, needs a server of its own.
- Seats, turns, votes, chat or reconnect tokens. Those are game state and game messages, keyed by the stable `selfId`.

## Develop

```sh
bun install
bun run hooks        # once per checkout: the git hooks
bun run test         # the wire, room and state rules, in-process
bun run dev          # the example Worker and the demo page, to try by hand
bun run netcheck                 # real browsers over WebRTC through the Worker
./scripts/netcheck.ts --bun-relay # the same checks through a local Bun process
```

`AGENTS.md` has the conventions and how a release is made.
