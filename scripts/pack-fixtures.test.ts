import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkPackedFixtures } from "./pack-check-browser";
import { createPackFixturesDir, removePackFixturesDir } from "./pack-fixtures";

const elsewhere = { shared: false, interfaces: [] };

/** A directory the pack check did not create, holding a file someone cares about. */
function withUnmarkedDir(run: (dir: string, file: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wb-unmarked-"));
  const file = path.join(dir, "packed-fixtures.json");
  writeFileSync(file, "{}");
  return Promise.resolve(run(dir, file)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("cleanup refuses a directory the pack check did not create and leaves it intact", async () => {
  await withUnmarkedDir((dir, file) => {
    expect(() => removePackFixturesDir(dir)).toThrow("has no .workbench-pack-fixtures marker");
    expect(existsSync(file)).toBe(true);
  });
});

test("the browser stage refuses a --fixtures directory the pack check did not create and leaves it intact", async () => {
  await withUnmarkedDir(async (dir, file) => {
    await expect(checkPackedFixtures(dir, undefined, elsewhere)).rejects.toThrow(
      "has no .workbench-pack-fixtures marker",
    );
    expect(existsSync(file)).toBe(true);
  });
});

test("two runs get different directories", () => {
  const first = createPackFixturesDir();
  const second = createPackFixturesDir();
  try {
    expect(second).not.toBe(first);
  } finally {
    removePackFixturesDir(first);
    removePackFixturesDir(second);
  }
  expect(existsSync(first)).toBe(false);
  expect(existsSync(second)).toBe(false);
});

test("a stale directory from a failed run is never reused", () => {
  const stale = createPackFixturesDir();
  writeFileSync(path.join(stale, "fixture-standalone"), "left over");
  const fresh = createPackFixturesDir();
  try {
    expect(fresh).not.toBe(stale);
    expect(readdirSync(fresh)).toEqual([".workbench-pack-fixtures"]);
    expect(existsSync(path.join(stale, "fixture-standalone"))).toBe(true);
  } finally {
    removePackFixturesDir(stale);
    removePackFixturesDir(fresh);
  }
});
