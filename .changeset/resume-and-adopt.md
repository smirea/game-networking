---
'@stefan.inc/game-networking': minor
---

A room that elects its host now goes on from the newest state anyone holds: `session.version` counts a state's changes across hosts, `joinRoom` takes a `resume` state a game kept from before a reload, and a host takes a newer state from any player who joins holding one (it gets a `state` event then). `createRoomCode()` now makes four capital letters, with no digits.
