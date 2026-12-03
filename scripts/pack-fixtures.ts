import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Marks a directory as created by `createPackFixturesDir`, so cleanup never deletes anything else. */
const OWNER_MARKER = ".workbench-pack-fixtures";

/** Creates a fresh, marked directory for one pack check run's fixtures. Runs never share or reuse one. */
export function createPackFixturesDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workbench-pack-fixtures-"));
  writeFileSync(path.join(dir, OWNER_MARKER), "Created by scripts/pack-check.ts for one run.\n");
  return dir;
}

/** Throws unless `dir` was created by `createPackFixturesDir`. */
export function assertPackFixturesDir(dir: string): void {
  if (existsSync(path.join(dir, OWNER_MARKER))) return;
  throw new Error(
    `Refusing to use or delete ${dir}: it has no ${OWNER_MARKER} marker, so the pack check did not create it.`,
  );
}

/** Deletes a fixtures directory created by `createPackFixturesDir`, and refuses any other directory. */
export function removePackFixturesDir(dir: string): void {
  assertPackFixturesDir(dir);
  rmSync(dir, { recursive: true, force: true });
}
