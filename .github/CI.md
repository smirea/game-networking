# Continuous integration

`workflows/ci.yml` runs on pull requests, default-branch pushes, and manual dispatches. Every check is its own job and the jobs run in parallel, so a run takes as long as its slowest check. A newer push to the same branch or pull request cancels the run in progress. All CI helpers run with Bun, pinned by `.bun-version`, including in Swift scaffolds.

Actions are pinned to commit SHAs. Dependabot checks for action updates weekly.

Bun jobs run the root `lint:ci`, `typecheck`, `test`, and `package` scripts, one job each. `package` fails when the npm tarball would hold anything but the source, the manifest, the README and the license. On pull requests, `changeset` fails when a change to the package has no changeset. Each takes seconds, so they start at once and run on every change, with no change detection in front of them. Keep CI checks read-only. `.bun-version` and `packageManager` pin Bun to the version used during scaffolding; update them together. Commit `bun.lock` after changing dependencies. CI caches package downloads, then always installs with `--frozen-lockfile`.

The pre-commit hook already ran lint, typecheck, and the tests before the commit existed. CI repeats them for what a hook can't see: a merge, a machine without the hooks, and the build. A CI failure the hook could have caught is a hook bug, so fix the hook. Tests follow the `tests` skill: logic only, in-process, never in a browser or a simulator. A new check is a package script first. Add it to the hook if it finishes in seconds, and to the `task` matrix as its own job.

Apps using env-manager never install or run it in CI: it is a global tool on the developer's machine. The committed readers (`env.ts`) and, for an Xcode target, `Config/check-env.sh` validate the environment wherever the code runs. Bun loads the tracked `.env` defaults for scripts run from the repository root. Where targets live in subdirectories, the workflow's top-level `env:` repeats the required defaults, because subdirectory scripts and xcodebuild read the process environment, and `Config/Base.xcconfig` includes the generated xcconfig only when it exists. Push deploy credentials to the repository's secrets with `env-manager sync github <env> --only <NAMES>`. Keep defaults harmless and complete enough for CI. If a test needs a credential, supply it explicitly through GitHub Actions secrets. Never commit `.env.local` or native local secrets, and never cache environment outputs.

No CI check needs a Mac.

Configure branch protection to require the generated job names you need. After renaming the default branch, update the workflow's push branch.

## Releases

`workflows/release.yml` runs after CI passes on a push to `master`. Its `scripts/release.ts` stops when `master` moved past the commit CI tested, turns pending changesets into a version and a `CHANGELOG.md` entry, publishes with `npm publish` unless npm already has that version, then commits the version to `master` as `github-actions[bot]`. Publishing comes before the push so a rerun converges. A push made with the workflow's token starts no CI run, so a release never triggers another. npm trusts this workflow by its file name through [trusted publishing](https://docs.npmjs.com/trusted-publishers), so no token is stored anywhere and every version carries provenance. Renaming `release.yml` breaks publishing until the trusted publisher on npmjs.com names the new file.

`scripts/netcheck.ts` is not part of CI or the hooks: it starts browsers and a local Worker. Run it by hand after changing anything under `src`.
