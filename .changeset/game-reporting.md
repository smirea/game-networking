---
'@stefan.inc/game-networking': minor
---

Add native finished-game reporting: `createGameId` and `isGameId` for shared game ids, `createGameReporter` for a persistent client-side retry outbox (with `observe` and a `report` option on `createHost`, `joinHost`, and `joinRoom` so every browser reports finished games across reloads and outages), and `handleGameReport` for idempotent `PUT <prefix>/<id>` server handlers.
