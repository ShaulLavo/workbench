import { createServer } from "node:http";
import path from "node:path";
import { once } from "node:events";
import { createServer as createViteServer } from "vite";
import { withLoopbackServer } from "./loopback-server";
import { requireLoopback } from "./require-loopback";

const apps = {
  harness: { root: "apps/harness", title: "Workbench Harness" },
  vibe: { root: "examples/vibe-builder", title: "Vibe Builder" },
} as const;

export async function withVerifyServer<T>(
  app: keyof typeof apps,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  requireLoopback();
  const { root, title } = apps[app];
  const server = createServer();
  return await withLoopbackServer(server, async (baseUrl) => {
    const vite = await createViteServer({
      root: path.resolve(import.meta.dirname, "..", root),
      server: { middlewareMode: { server }, ws: { server }, watch: null },
    });
    server.on("request", vite.middlewares);
    try {
      const response = await fetch(baseUrl, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok || !(await response.text()).includes(`<title>${title}`)) {
        throw new Error(`Expected ${title} at ${baseUrl}, received HTTP ${response.status}`);
      }
      return await run(baseUrl);
    } finally {
      await vite.close();
    }
  });
}

async function serve(): Promise<void> {
  const app = process.argv[2];
  if (app !== "harness" && app !== "vibe")
    throw new Error("Usage: bun scripts/verify-server.ts harness|vibe");

  const stop = Promise.race([once(process, "SIGTERM"), once(process, "SIGINT")]);
  await withVerifyServer(app, async (baseUrl) => {
    console.log(`Workbench verification server ready ${baseUrl}`);
    await stop;
  });
}

if (import.meta.main) await serve();
