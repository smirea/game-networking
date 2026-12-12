---
'@stefan.inc/game-networking': minor
---

Serve rooms from a single Bun process with `createBunSignal` and `BunSignalData` from `@stefan.inc/game-networking/bun`. Both the Worker and Bun adapter now use the same room membership, password, listing, signaling and reconnect logic. Existing Worker and browser entry points are unchanged.
