import index from "../example/demo/index.html";
import { handleGameReport } from "../src/index.ts";

const root = new URL("..", import.meta.url).pathname;

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = server;
  await server.stop(true);
  return port!;
}

/**
 * The example signaling Worker under `wrangler dev` and the demo page, each on a port of its own choosing unless one
 * is given. `demoUrl` builds the page's address for one player.
 */
export async function startStack(options: { signalPort?: number; demoPort?: number; secret?: string } = {}) {
  const secret = options.secret ?? "dev-secret";
  const signalPort = options.signalPort ?? (await freePort());
  const inspectorPort = await freePort();
  const startSignal = async () => {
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
      if (up) return wrangler;
      if (tries === 150) throw new Error("wrangler dev did not start within 30 seconds");
      await Bun.sleep(200);
    }
  };
  const stopSignal = async () => {
    wrangler.kill("SIGTERM");
    await wrangler.exited;
  };
  let wrangler = await startSignal();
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
    /** Takes the signaling Worker down and brings a fresh one up on the same port, with nothing of the old one left. */
    async restartSignal() {
      await stopSignal();
      wrangler = await startSignal();
    },
    async stop() {
      await demo.stop(true);
      await stopSignal();
    },
  };
}
