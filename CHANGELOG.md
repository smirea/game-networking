# @stefan.inc/game-networking

## 0.2.0

### Minor Changes

- d83fc5d: `joinRoom`: a session for a room that elects its host. The first player in hosts it, and when the host leaves, the next player in its roster hosts the room from the state it held and the rest follow. `create: false` joins without starting a room.

## 0.1.0

### Minor Changes

- 73df21a: First release: host and peer sessions over WebRTC with a reliable and a lossy lane, rooms and a room list, the host's state mirrored to every peer with an optional view per player, removing a player, taking a room over, an in-process transport for tests, and the signaling Worker (`@stefan.inc/game-networking/worker`).
