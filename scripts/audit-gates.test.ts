import { execFileSync } from "node:child_process";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { compilerViolations } from "./compiler-census";
import { withLoopbackServer } from "./loopback-server";
import { verifyDependencyLicenses, verifyNoticeContents } from "./package-licenses";
import { readChunkGraph } from "./packed-chunks";
import { assertExactCounts, compareAllowances, parseBaseline, resolveBaseRef } from "./quality-duplicates";

const file = "fixture.tsx";
const exception = {
  file,
  symbol: "Integration",
  directive: "use no memo",
  reason: "fixture for a mutable integration",
};
const integration = `export function Integration() { "use no memo"; return <div />; }`;

test("compiler exceptions cover only the named function and exact directive", () => {
  const source =
    integration +
    `
    export function Another() { "use no memo"; return <div />; }
    export function Broken({ flag }: { flag: boolean }) {
      if (flag) useState(0);
      return <div />;
    }
    import { useState } from "react";
  `;
  const errors = compilerViolations(file, source, [exception]);
  expect(errors).toHaveLength(2);
  expect(errors).toContain(`${file}:Another: unapproved 'use no memo' directive`);
  expect(errors.some((error) => error.includes("Hooks must always be called"))).toBe(true);
});

test("compiler checks distinguish directives from strings and reject stale exceptions", () => {
  const source = `
    // "use no memo"
    export const sample = "use no memo";
    export function Integration() { const value = 1; "use no memo"; return <div>{value}</div>; }
  `;
  expect(compilerViolations(file, source, [])).toEqual([]);
  expect(compilerViolations(file, source, [exception])).toEqual([
    `${file}:Integration: stale 'use no memo' exception (${exception.reason})`,
  ]);
  const alternate = compilerViolations(file, '"use no forget"; ' + integration, [exception]);
  expect(alternate).toContain(`${file}:<module>: unapproved 'use no forget' directive`);
});

function withFixture(run: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wb-gate-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fixtureFile(dir: string, file: string, contents: string): void {
  const target = path.join(dir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

test("licenses are checked through an installed peer and its transitive dependencies", () => {
  withFixture((dir) => {
    fixtureFile(
      dir,
      "package.json",
      JSON.stringify({
        name: "workbench-fixture",
        version: "1.0.0",
        peerDependencies: { renderer: "1.0.0", unused: "1.0.0" },
        peerDependenciesMeta: { unused: { optional: true } },
      }),
    );
    fixtureFile(
      dir,
      "node_modules/renderer/package.json",
      JSON.stringify({
        name: "renderer",
        version: "1.0.0",
        license: "MIT",
        dependencies: { parser: "1.0.0" },
      }),
    );
    fixtureFile(dir, "node_modules/renderer/LICENSE", "Renderer license");
    const parser = "node_modules/renderer/node_modules/parser";
    const parserManifest = { name: "parser", version: "1.0.0", license: "CC-BY-4.0" };
    fixtureFile(dir, `${parser}/package.json`, JSON.stringify(parserManifest));
    expect(() => verifyDependencyLicenses(dir)).toThrow(/parser@1.0.0 has an unapproved license/);
    fixtureFile(
      dir,
      `${parser}/package.json`,
      JSON.stringify({ ...parserManifest, license: "BSD-3-Clause" }),
    );
    expect(() => verifyDependencyLicenses(dir)).toThrow(/parser@1.0.0 does not ship a license file/);
    fixtureFile(dir, `${parser}/LICENSE`, "Parser license");
    expect(verifyDependencyLicenses(dir)).toBe(2);
  });
});

test("checks installed optional peers of transitive packages", () => {
  withFixture((dir) => {
    fixtureFile(
      dir,
      "package.json",
      JSON.stringify({ name: "consumer", version: "1.0.0", dependencies: { renderer: "1.0.0" } }),
    );
    fixtureFile(
      dir,
      "node_modules/renderer/package.json",
      JSON.stringify({
        name: "renderer",
        version: "1.0.0",
        license: "MIT",
        peerDependencies: { parser: "1.0.0" },
        peerDependenciesMeta: { parser: { optional: true } },
      }),
    );
    fixtureFile(dir, "node_modules/renderer/LICENSE", "Renderer license");
    expect(verifyDependencyLicenses(dir)).toBe(1);
    fixtureFile(
      dir,
      "node_modules/parser/package.json",
      JSON.stringify({ name: "parser", version: "1.0.0", license: "CC-BY-4.0" }),
    );
    expect(() => verifyDependencyLicenses(dir)).toThrow(/parser@1.0.0 has an unapproved license/);
  });
});

test("notices must contain the upstream text even when the package heading survives", () => {
  withFixture((dir) => {
    const packageRoot = path.resolve(import.meta.dirname, "../packages/workbench");
    for (const file of ["LICENSE", "NOTICE"]) {
      fixtureFile(dir, file, readFileSync(path.join(packageRoot, file), "utf8"));
    }
    const file = "THIRD_PARTY_NOTICES.txt";
    const notices = readFileSync(path.join(packageRoot, file), "utf8");
    fixtureFile(dir, file, notices.replace("Copyright (c) 2023 thang-nm", ""));
    expect(() => verifyNoticeContents(dir, [])).toThrow(
      /missing upstream license or notice text for @iconify-json\/catppuccin/,
    );
    fixtureFile(dir, file, notices);
    expect(() => verifyNoticeContents(dir, [])).not.toThrow();
  });
});

test("packed graph follows re-exports and dynamic imports and rejects broken chunk links", () => {
  withFixture((dir) => {
    fixtureFile(dir, "index.js", 'export * from "./part.js";');
    fixtureFile(dir, "part.js", 'export const load = () => import("./split.js");');
    fixtureFile(dir, "split.js", 'import "react/compiler-runtime";');
    const reachable = readChunkGraph(dir)("index.js").flatMap((chunk) => Array.from(chunk.specifiers));
    expect(reachable).toContain("react/compiler-runtime");
    rmSync(path.join(dir, "split.js"));
    expect(() => readChunkGraph(dir)("index.js")).toThrow(/Invalid packed import .\/split.js/);
  });
});

test("a failed verifier closes its dynamically bound server and leaves another server running", async () => {
  const otherServer = createServer((_req, res) => res.end("other"));
  const failingServer = createServer((_req, res) => res.end("failing"));
  await withLoopbackServer(otherServer, async (otherUrl) => {
    let failingUrl: string | undefined;
    const failed = withLoopbackServer(failingServer, async (url) => {
      failingUrl = url;
      expect(url).not.toBe(otherUrl);
      const response = await fetch(url);
      expect(await response.text()).toBe("failing");
      throw new Error("fixture page error");
    });
    await expect(failed).rejects.toThrow("fixture page error");
    expect(failingServer.listening).toBe(false);
    expect(failingUrl).toBeDefined();
    await expect(fetch(failingUrl!, { signal: AbortSignal.timeout(5_000) })).rejects.toThrow();
    const response = await fetch(otherUrl);
    expect(await response.text()).toBe("other");
  });
});

test("duplicate baseline validates reasons, allowances, exact scan counts, and base ref selection", () => {
  const valid = parseBaseline({
    version: 1,
    fingerprints: { "0123456789abcdef": 2 },
    reasons: { "0123456789abcdef": "Deferred fixture duplication." },
  });
  expect(valid["0123456789abcdef"]).toBe(2);
  expect(() =>
    parseBaseline({
      version: 1,
      fingerprints: { "0123456789abcdef": 1 },
      reasons: {},
    }),
  ).toThrow(/missing a reason/);
  expect(() =>
    parseBaseline({
      version: 1,
      fingerprints: { "0123456789abcdef": 1 },
      reasons: { "0123456789abcdef": "line1\nline2" },
    }),
  ).toThrow(/single-line/);
  expect(() => compareAllowances({ "0123456789abcdef": 2 }, { "0123456789abcdef": 1 })).toThrow(
    /increases allowance/,
  );
  expect(() => compareAllowances({ fedcba9876543210: 1 }, {})).toThrow(/adds allowance/);
  expect(() => compareAllowances({ "0123456789abcdef": 1 }, { "0123456789abcdef": 2 })).not.toThrow();

  expect(() => assertExactCounts({ "0123456789abcdef": 2 }, { "0123456789abcdef": 1 })).toThrow(
    /stale duplicate baseline allowance/,
  );
  expect(() => assertExactCounts({ "0123456789abcdef": 1 }, {})).toThrow(
    /stale duplicate baseline allowance/,
  );
  expect(() => assertExactCounts({}, { "0123456789abcdef": 1 })).toThrow(/unbaselined duplicate/);
  expect(() => assertExactCounts({ "0123456789abcdef": 1 }, { "0123456789abcdef": 2 })).toThrow(
    /undercounts/,
  );
  expect(() => assertExactCounts({ "0123456789abcdef": 2 }, { "0123456789abcdef": 2 })).not.toThrow();

  const repoRoot = path.resolve(import.meta.dirname, "..");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  const mergeBase = execFileSync("git", ["merge-base", "HEAD", "origin/main"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  expect(resolveBaseRef(repoRoot, { JSCPD_BASE_REF: head })).toBe(head);
  expect(resolveBaseRef(repoRoot, { JSCPD_BASE_REF: "" })).toBe(mergeBase);
  expect(resolveBaseRef(repoRoot, {})).toBe(mergeBase);
  expect(() => resolveBaseRef(repoRoot, { JSCPD_BASE_REF: "not-a-commit" })).toThrow(
    /must be a full commit ID/,
  );
});

/**
 * Lints each source as its own spec where the harness override applies, using the repository's
 * Oxlint config, in one Oxlint run. Returns the files Oxlint reported `no-restricted-imports` for.
 */
function restrictedHarnessSpecs(sources: readonly string[]): Set<string> {
  let output = "";
  withFixture((dir) => {
    const specDir = path.join(dir, "apps/harness/e2e");
    mkdirSync(specDir, { recursive: true });
    sources.forEach((source, index) => {
      writeFileSync(path.join(specDir, `probe-${index}.spec.ts`), `${source}\nexport {};\n`);
    });
    const config = path.join(dir, ".oxlintrc.json");
    writeFileSync(config, readFileSync(path.resolve(import.meta.dirname, "../.oxlintrc.json"), "utf8"));
    const oxlint = path.resolve(import.meta.dirname, "../node_modules/.bin/oxlint");
    const args = ["-c", config, "-A", "no-unused-vars", "--format", "unix", "apps/harness/e2e"];
    try {
      execFileSync(oxlint, args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      output = String((error as { stdout?: string }).stdout);
    }
  });
  const reported = output.split("\n").filter((line) => line.includes("no-restricted-imports"));
  return new Set(reported.map((line) => path.basename(line.split(":")[0] ?? "")));
}

test("harness specs take `test` only from ./harness, while `expect` and types may come from Playwright", () => {
  const bypasses = [
    'import { test } from "@playwright/test";',
    'import test from "@playwright/test";',
    'import { test } from "playwright/test";',
    'import test from "playwright/test";',
    'import * as playwright from "@playwright/test";',
    'export { test } from "@playwright/test";',
  ];
  const allowed = [
    'import { expect, type Page } from "@playwright/test";',
    'import type { Browser } from "@playwright/test";',
    'import { expect } from "playwright/test";',
  ];
  const sources = bypasses.concat(allowed);
  const restricted = restrictedHarnessSpecs(sources);
  const verdicts = sources.map((source, index) => ({
    source,
    restricted: restricted.has(`probe-${index}.spec.ts`),
  }));
  expect(verdicts).toEqual(sources.map((source, index) => ({ source, restricted: index < bypasses.length })));
}, 60_000); // A hang cap only: one Oxlint run, which a busy host can slow past Bun's 5 s default.
