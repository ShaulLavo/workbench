import { existsSync, readFileSync } from "node:fs";

/** Installed only on the shared build host, where other jobs' containers change interfaces. */
const RUNNER = "/work/heavy-runner/current/run.js";

/** Where browser tests are about to run: whether it is the shared host, and the interfaces they can see. */
export interface BrowserTestHost {
  readonly shared: boolean;
  readonly interfaces: readonly string[];
}

/** Interface names from `/proc/net/dev`, which also lists interfaces that are down or have no address. */
export function interfaceNames(table: string): string[] {
  return table
    .split("\n")
    .filter((line) => line.includes(":"))
    .map((line) => line.slice(0, line.indexOf(":")).trim());
}

function currentHost(): BrowserTestHost {
  if (process.platform !== "linux" || !existsSync(RUNNER)) return { shared: false, interfaces: [] };
  return { shared: true, interfaces: interfaceNames(readFileSync("/proc/net/dev", "utf8")) };
}

/**
 * The caller's own command is never rebuilt: inline settings are not visible from here, and echoing
 * the environment could print secrets. The runner passes the environment through.
 */
const PREFIX = `bun ${RUNNER} --host local --class browser --net loopback workbench-browser -- env`;

/**
 * Refuses to start browser tests on the shared host unless they run in a network namespace that
 * holds only loopback. Chromium aborts every in-flight request, localhost ones included, with
 * `net::ERR_NETWORK_CHANGED` when any host interface changes, which leaves the harness blank.
 * Everywhere else (hosted CI, laptops) it does nothing.
 */
export function requireLoopback(host: BrowserTestHost = currentHost()): void {
  if (!host.shared) return;
  const outside = host.interfaces.filter((name) => name !== "lo");
  if (outside.length === 0) return;
  throw new Error(
    [
      `Workbench browser tests need a loopback-only network on this host, but can see ${outside.join(", ")}.`,
      "Other jobs' containers change interfaces here, and Chromium then aborts its requests (net::ERR_NETWORK_CHANGED).",
      "Put this in front of your own command line, unchanged, inline VAR=value settings included:",
      `  ${PREFIX}`,
      "For example, `bun run test:browser:run` becomes:",
      `  ${PREFIX} bun run test:browser:run`,
    ].join("\n"),
  );
}
