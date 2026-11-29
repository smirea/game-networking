#!/usr/bin/env bun
import { startStack } from "./stack.ts";

/*
 * The example signaling Worker and the demo page, to try the package by hand. Open each address in a window of its
 * own; change `id` for every extra player and `room` for another table. `&view=1` on the host sends each player only
 * its own hand, and `&takeover=1` hosts a room someone else is hosting. `&elect=1` on every player of a room, in
 * place of `role`, makes it a room that elects its host.
 */
const stack = await startStack({ signalPort: 8787, demoPort: 8788 });
console.log(`Host: ${stack.demoUrl({ role: "host", id: "host", name: "Host", room: "main" })}`);
console.log(`Peer: ${stack.demoUrl({ role: "peer", id: "alice", name: "Alice", room: "main" })}`);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => void stack.stop().then(() => process.exit(0)));
