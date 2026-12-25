# @stefan.inc/game-networking

## 0.6.1

### Patch Changes

- 806eb7a: Internal cleanup: `RoomSession.setName` comes from `Session` and shares its name check. No API change.

## 0.6.0

### Minor Changes

- 75f52e4: Serve rooms from a single Bun process with `createBunSignal` and `BunSignalData` from `@stefan.inc/game-networking/bun`. Both the Worker and Bun adapter now use the same room membership, password, listing, signaling and reconnect logic. Replacing a host introduces its successor directly to waiting peers without reporting an empty room in between. Existing Worker and browser entry points are unchanged.

## 0.5.0

### Minor Changes

- 589064d: Add optional per-room `password` support (with `locked` on `RoomListing` and fatal `wrong-password` error code) and `session.setName(name)` for live player roster renaming.

## 0.4.0

### Minor Changes

- 5ca6cec: Add native finished-game reporting: `createGameId` and `isGameId` for shared game ids, `createGameReporter` for a persistent client-side retry outbox (with `observe` and a `report` option on `createHost`, `joinHost`, and `joinRoom` so every browser reports finished games across reloads and outages), and `handleGameReport` for idempotent `PUT <prefix>/<id>` server handlers.

## 0.3.1

### Patch Changes

- 9f3c8fa: The `replaced` error a peer gets when its player joins from a newer tab now reads as a sentence a game can show, without the player's id in it.

## 0.3.0

### Minor Changes

- 0b95420: A room that elects its host now goes on from the newest state anyone holds: `session.version` counts a state's changes across hosts, `joinRoom` takes a `resume` state a game kept from before a reload, and a host takes a newer state from any player who joins holding one (it gets a `state` event then). `createRoomCode()` now makes four capital letters, with no digits.

## 0.2.0

### Minor Changes

- d83fc5d: `joinRoom`: a session for a room that elects its host. The first player in hosts it, and when the host leaves, the next player in its roster hosts the room from the state it held and the rest follow. `create: false` joins without starting a room.

## 0.1.0

### Minor Changes

- 73df21a: First release: host and peer sessions over WebRTC with a reliable and a lossy lane, rooms and a room list, the host's state mirrored to every peer with an optional view per player, removing a player, taking a room over, an in-process transport for tests, and the signaling Worker (`@stefan.inc/game-networking/worker`).
