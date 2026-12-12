import { $ } from "bun";

// npm 12 keys the result by package name, and earlier versions return an array.
const [{ files }] = Object.values(await $`npm pack --dry-run --json`.quiet().json()) as [
  { files: { path: string }[] },
];
const paths = files.map((file) => file.path);
const unexpected = paths.filter(
  (path) =>
    !["LICENSE", "README.md", "package.json"].includes(path) && !/^src\/.+\.ts$/.test(path),
);
const tests = paths.filter((path) => path.endsWith(".test.ts"));
const entries = ["src/index.ts", "src/worker/index.ts", "src/bun.ts", "src/signal-relay.ts"].filter((path) => !paths.includes(path));

if (unexpected.length || tests.length || entries.length) {
  console.error(
    "The package must hold only the source, the manifest, the README and the license. It holds:",
  );
  for (const path of paths.toSorted()) console.error(`  ${path}`);
  process.exit(1);
}
console.log(
  `The package holds ${paths.length} files: the source, the manifest, the README and the license.`,
);
