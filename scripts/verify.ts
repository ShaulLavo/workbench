import { spawnSync } from "node:child_process";

/** The two halves of `bun run verify`: the registry-backed install, then everything under loopback. */
export interface VerifyStages {
  /** Runs `verify:pack`; its stdout is the fixtures directory. */
  readonly install: () => { readonly status: number; readonly stdout: string };
  /** Runs `verify:loopback` against that fixtures directory and returns its exit code. */
  readonly loopback: (fixturesDir: string) => number;
}

/** Runs the install stage, and the loopback stage only if the install succeeded. Returns the exit code. */
export function runVerify(stages: VerifyStages): number {
  const install = stages.install();
  if (install.status !== 0) return install.status;
  return stages.loopback(install.stdout.trim());
}

const spawnedStages: VerifyStages = {
  install: () => {
    const result = spawnSync("bun", ["run", "--silent", "verify:pack"], {
      stdio: ["inherit", "pipe", "inherit"],
      encoding: "utf8",
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? "" };
  },
  loopback: (fixturesDir) =>
    spawnSync("bun", ["run", "verify:loopback"], {
      stdio: "inherit",
      env: { ...process.env, WORKBENCH_PACK_FIXTURES: fixturesDir },
    }).status ?? 1,
};

if (import.meta.main) process.exit(runVerify(spawnedStages));
