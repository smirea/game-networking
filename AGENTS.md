# What this is

`@stefan.inc/game-networking`: host-authoritative peer-to-peer networking for small browser games among friends. `README.md` is the reference for what it does and how a game uses it; keep it true when the API changes.

- It is for trusted groups. Never add anything whose only purpose is to stop a player cheating (tokens, signatures, server-side validation). A game hides information by sending each peer its own `view`.
- It is meant to cover the games under `~/code`, which will move to it one by one, and not to be a general framework. Add a feature when one of those games needs it, in the shape that game needs. What a game can do with a message or with its state (seats, turns, votes, chat, lobby settings) stays in the game.
- No backwards compatibility on the wire: the host and its peers are always the same build of the same game, and each game deploys its own Worker from the same version.

# Stack

- Runtime: Bun for tooling; the library itself runs in browsers and the Worker on Cloudflare
- Language: TypeScript, shipped as source with no build step and no runtime dependencies
- Linting: Oxlint
- Git Hooks: Lefthook

# Layout

- `src/session.ts` is the whole protocol between a host and its peers: the roster, messages, presence, the state and its per-peer views, removal. It talks to a `Transport` (`src/transport.ts`) and knows nothing of WebRTC.
- `src/room.ts` is `joinRoom`, the session of a room that elects its host. It holds no protocol of its own: it is a peer session that turns itself into a host session when the room has none, and the Worker's one-host rule is the whole election.
- `src/webrtc.ts` is the real transport and `src/memory.ts` the in-process one. Both implement rooms, the room list and takeover, so whatever a session does can be tested in-process. A change to one transport's behavior is made in both.
- `src/wire.ts` is what crosses a link; `src/signal-protocol.ts` is what crosses the signaling socket, and it is pure types and constants because the Worker checks it without the DOM.
- `src/patch.ts` is the JSON diff the state travels as.
- `src/report-protocol.ts` is the finished-game id format (`createGameId`, `isGameId`) and `handleGameReport` (`PUT <prefix>/<id>`), pure Fetch API so both Workers and Bun servers can mount it; `src/report.ts` is `createGameReporter`, the persistent browser outbox with retries and `observe` for sessions.
- `src/signal-relay.ts` owns the signaling room rules. `src/bun.ts` mounts them on a single Bun process. Keep Bun types behind the `./bun` entry point.
- `src/worker/index.ts` is the signaling Worker's side: `handleSignal`, the `SignalHub` Durable Object (one for every room of a deployment, keeping all it knows in socket tags and attachments), and the re-exported `handleGameReport` / `createGameId` / `isGameId` helpers. It is type-checked against the Workers runtime by its own `tsconfig.json`.
- `example/` is a deployable Worker that only signals, and the demo page. `scripts/stack.ts` runs both locally on free ports.

# Checks and tests

- `bun run lint`, `bun run typecheck` and `bun run test` each finish in seconds. The type check is three projects: the repo, the Worker against the Workers runtime, and the entry point under the strictest compiler settings (`tsconfig.consumer.json`), because a game's compiler checks the shipped source under the game's own settings. The pre-commit hook runs all three in parallel: lint fixes on the staged files, then the type check and the whole test suite. CI runs them again with `package`, one parallel job each. `.github/CI.md` has the details.
- Read the `tests` skill before adding, changing, or fixing a test. Tests are `*.test.ts` files beside the code they cover and run in-process under `bun test` over the memory transport, with no browser, server, network or clock. Each one states a rule of the wire, the rooms or the state.
- `./scripts/netcheck.ts` is the check that the package works: real browsers over real WebRTC through the example Worker under `wrangler dev`, across two rooms, a reload of a peer and of the host, a restart of the Worker, removal, a takeover and an elected room losing its hosts. Run it after changing anything under `src`. Run `./scripts/netcheck.ts --bun-relay` as well for changes to signaling or the Bun adapter. Add a step to it for a new behavior. It is not a test: it runs in no hook and not in CI.
- A new check is a package script first. Add it to the hook only if it finishes in seconds, and to CI as its own entry in the `task` matrix.

# Releases

- The package is published to npm from `master`. `files` publishes `src` without the tests, beside the README and `LICENSE`; `bun run package` fails when the tarball holds anything else.
- Every push to `master` whose CI passes runs `.github/workflows/release.yml`, which turns the pending changesets into a version and a `CHANGELOG.md` entry, publishes it, and commits the version to `master`. `.github/CI.md` has the details.
- A change to `src` (tests aside) or `package.json` adds a changeset in the same change: `.changeset/<short-name>.md`, with `'@stefan.inc/game-networking': patch`, `minor`, or `major` as its front matter and a sentence or two for the changelog, written for someone upgrading a game. The pull request check and the pre-push hook fail without one. A change that should not release takes `bunx changeset add --empty`.
- Never publish a major version without asking the maintainer to confirm the major bump first. Until 1.0.0 a change that breaks a game is a `minor`.
- Changesets that land on `master` together release as one version, at the highest level among them.
