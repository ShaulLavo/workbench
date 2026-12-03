import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkPackedFixtures } from "./pack-check-browser";

const ROOT = process.cwd();
/** Outside the checkout, so fixtures can't resolve the workspace's own node_modules. One per checkout. */
const FIXTURES_DIR = path.join(
  os.tmpdir(),
  `workbench-verify-pack-${createHash("sha256").update(ROOT).digest("hex").slice(0, 12)}`,
);

function runInherit(cmd: string, args: readonly string[]): void {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(" ")}) with status ${result.status}`);
  }
}

/** Packs the release candidate and installs and checks its fixtures. Needs the registry. */
function install(): void {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "workbench-verify-pack-candidate-"));
  try {
    runInherit("bun", ["scripts/pack-release.ts", "--out-dir", tempDir, "--allow-dirty"]);
    const manifestPath = path.join(tempDir, "candidate-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { readonly tarballFile: string };
    const tarballPath = path.join(tempDir, manifest.tarballFile);
    runInherit("bun", [
      "scripts/pack-check.ts",
      "--tarball",
      tarballPath,
      "--manifest",
      manifestPath,
      "--fixtures",
      FIXTURES_DIR,
    ]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const stage = process.argv[2];
if (stage === "install") install();
else if (stage === "browser") await checkPackedFixtures(FIXTURES_DIR, undefined);
else throw new Error("Usage: bun scripts/verify-pack.ts install|browser");
