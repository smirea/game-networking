---
'@stefan.inc/game-networking': minor
---

`joinRoom`: a session for a room that elects its host. The first player in hosts it, and when the host leaves, the next player in its roster hosts the room from the state it held and the rest follow. `create: false` joins without starting a room.
