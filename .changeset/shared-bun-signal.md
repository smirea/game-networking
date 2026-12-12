---
'@stefan.inc/game-networking': minor
---

Serve rooms from a single Bun process with `createBunSignal` and `BunSignalData` from `@stefan.inc/game-networking/bun`. Both the Worker and Bun adapter now use the same room membership, password, listing, signaling and reconnect logic. Replacing a host introduces its successor directly to waiting peers without reporting an empty room in between. Existing Worker and browser entry points are unchanged.
