import index from "../example/demo/index.html";
import { createBunSignal, type BunSignalData } from "../src/bun.ts";
import { handleGameReport } from "../src/index.ts";

const root = new URL("..", import.meta.url).pathname;

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop(true);
  return port!;
}

/**
 * The example signaling Worker (or the in-process Bun relay with --bun-relay) and the demo, each on a free port unless one
 * is given. `demoUrl` builds the page's address for one player.
 */
export async function startStack(options: { signalPort?: number; demoPort?: number; secret?: string } = {}) {
  const secret = options.secret ?? "dev-secret";
  const signalPort = options.signalPort ?? (await freePort());
  const inspectorPort = await freePort();
  const startSignal = async () => {
    if (Bun.argv.includes("--bun-relay")) {
      const { fetch, websocket } = createBunSignal({ secret });
      const server = Bun.serve<BunSignalData>({ hostname: "127.0.0.1", port: signalPort, development: false, websocket, fetch });
      return () => server.stop(true);
    }
    const wrangler = Bun.spawn(
      [
        "bun",
        "x",
        "wrangler",
        "dev",
        "--config",
        "example/wrangler.jsonc",
        "--ip",
        "127.0.0.1",
        "--port",
        String(signalPort),
        "--inspector-port",
        String(inspectorPort),
        "--var",
        `SIGNAL_SECRET:${secret}`,
        "--show-interactive-dev-session=false",
      ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    for (let tries = 0; ; tries++) {
      if (wrangler.exitCode !== null)
        throw new Error(`wrangler dev exited:\n${await new Response(wrangler.stderr).text()}`);
      const up = await fetch(`http://127.0.0.1:${signalPort}/`).then(
        (response) => response.status === 426,
        () => false,
      );
      if (up) break;
      if (tries === 150) throw new Error("wrangler dev did not start within 30 seconds");
      await Bun.sleep(200);
    }
    return async () => {
      wrangler.kill("SIGTERM");
      await wrangler.exited;
    };
  };
  let stopSignal = await startSignal();
  const signal = `ws://127.0.0.1:${signalPort}`;
  const reports = new Map<string, unknown>();
  let reportCalls = 0;
  let reportsDown = false;
  const demo = Bun.serve({
    hostname: "127.0.0.1",
    port: options.demoPort ?? 0,
    development: false,
    routes: { "/": index },
    async fetch(request) {
      if (new URL(request.url).pathname.startsWith("/api/games/")) {
        reportCalls += 1;
        if (reportsDown) return new Response("unavailable", { status: 503 });
        const response = await handleGameReport(request, {
          parse: (raw) => {
            if (typeof raw !== "object" || raw === null) throw new Error("Invalid report");
            return raw;
          },
          save: (id, entry) => {
            if (!reports.has(id)) reports.set(id, entry);
          },
        });
        if (response) return response;
      }
      return new Response("Not found", { status: 404 });
    },
  });

  return {
    signal,
    secret,
    reports,
    get reportCalls() {
      return reportCalls;
    },
    setReportsDown(down: boolean) {
      reportsDown = down;
    },
    demoUrl(player: Record<string, string>) {
      const url = new URL(demo.url);
      url.search = new URLSearchParams({ signal, secret, ...player }).toString();
      return url.href;
    },
    /** Bring up a fresh relay on the same port, with no room state from the old one. */
    async restartSignal() {
      await stopSignal();
      stopSignal = await startSignal();
    },
    async stop() {
      await demo.stop(true);
      await stopSignal();
    },
  };
}
