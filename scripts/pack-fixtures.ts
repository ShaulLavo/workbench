import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Marks a directory as created by `createPackFixturesDir`, so cleanup never deletes anything else.
 * It holds the directory's own real path, so a copy of the directory, marker included, is refused.
 */
const OWNER_MARKER = ".workbench-pack-fixtures";

/** Creates a fresh, marked directory for one pack check run's fixtures. Runs never share or reuse one. */
export function createPackFixturesDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workbench-pack-fixtures-"));
  writeFileSync(path.join(dir, OWNER_MARKER), `${realpathSync(dir)}\n`);
  return dir;
}

/** Throws unless `dir` was created by `createPackFixturesDir`. */
export function assertPackFixturesDir(dir: string): void {
  const marker = path.join(dir, OWNER_MARKER);
  if (existsSync(marker) && readFileSync(marker, "utf8").trim() === realpathSync(dir)) return;
  throw new Error(
    `Refusing to use or delete ${dir}: it has no ${OWNER_MARKER} marker for this directory, so the pack check did not create it.`,
  );
}

/** Deletes a fixtures directory created by `createPackFixturesDir`, and refuses any other directory. */
export function removePackFixturesDir(dir: string): void {
  assertPackFixturesDir(dir);
  rmSync(dir, { recursive: true, force: true });
}
