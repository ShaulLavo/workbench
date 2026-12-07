import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as candidate from "../packages/workbench/src/tree/model";

const PATH_COUNTS = [10_000, 50_000] as const;
const WARMUP_ROUNDS = 5;
const SAMPLE_ROUNDS = 15;
// Keep each gated CPU sample well above Linux threadCpuUsage tick quantization (1-4 ms).
const PREPARED_COLD_TARGET_PATHS = 100_000;
const PREPARED_REMOUNTS = 131_072;
const BASELINE_HEADROOM = 1.2;
const SOURCE_DIR = "packages/workbench/src";
const GATED_METRICS = ["preparedCold", "preparedRemount"] as const;

type TreeModel = Pick<typeof candidate, "FileTreeModel" | "prepareFileTreeInput">;
type Timings = {
  readonly preparedCold: number;
  readonly preparedRemount: number;
  readonly rawCold: number;
  readonly rawRemount: number;
};

/** Matches Fregat's pre-cutover `file-tree-prepared-input-benchmark.ts` path layout 1-to-1. */
function deterministicPaths(pathCount: number): readonly string[] {
  const paths: string[] = [];
  for (let index = 0; index < pathCount; index += 1) {
    const group = index % 250;
    const feature = Math.floor(index / 250) % 40;
    const directory = `packages/package-${String(group).padStart(3, "0")}/feature-${String(feature).padStart(2, "0")}`;
    if (index % 11 === 0) {
      paths.push(`${directory}/nested-${String(index).padStart(5, "0")}/`);
      continue;
    }
    const extension = index % 5 === 0 ? "tsx" : "ts";
    paths.push(`${directory}/file-${String(index).padStart(5, "0")}.${extension}`);
  }
  return paths;
}

function median(samples: readonly number[]): number {
  const sorted = samples.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function measureCpu<T>(run: () => T): [result: T, milliseconds: number] {
  Bun.gc(true);
  // Tree construction is synchronous. Exclude time spent waiting for a CPU.
  const start = process.threadCpuUsage();
  const result = run();
  const { user, system } = process.threadCpuUsage(start);
  return [result, (user + system) / 1_000];
}

function measureRound(model: TreeModel, paths: readonly string[]): Timings {
  const { FileTreeModel, prepareFileTreeInput } = model;
  const coldRuns = Math.max(1, Math.ceil(PREPARED_COLD_TARGET_PATHS / paths.length));
  const rawMount = () => {
    new FileTreeModel({ paths }).getSnapshot();
  };
  const [, rawCold] = measureCpu(rawMount);
  const [, rawRemount] = measureCpu(rawMount);
  const [preparedInput, preparedColdBatch] = measureCpu(() => {
    let latest = prepareFileTreeInput(paths);
    new FileTreeModel({ preparedInput: latest }).getSnapshot();
    for (let run = 1; run < coldRuns; run += 1) {
      latest = prepareFileTreeInput(paths);
      new FileTreeModel({ preparedInput: latest }).getSnapshot();
    }
    return latest;
  });
  // Batch the cheap prepared mounts so one CPU clock tick cannot dominate a sample.
  const [, remountBatch] = measureCpu(() => {
    for (let mount = 0; mount < PREPARED_REMOUNTS; mount += 1) {
      new FileTreeModel({ preparedInput }).getSnapshot();
    }
  });
  return {
    preparedCold: preparedColdBatch / coldRuns,
    preparedRemount: remountBatch / PREPARED_REMOUNTS,
    rawCold,
    rawRemount,
  };
}

function medianTimings(samples: readonly Timings[]): Timings {
  return {
    preparedCold: median(samples.map((row) => row.preparedCold)),
    preparedRemount: median(samples.map((row) => row.preparedRemount)),
    rawCold: median(samples.map((row) => row.rawCold)),
    rawRemount: median(samples.map((row) => row.rawRemount)),
  };
}

function runForCount(pathCount: number, baseline?: TreeModel) {
  const paths = deterministicPaths(pathCount);
  const samples: Timings[] = [];
  const references: Timings[] = [];
  const coldRatios: number[] = [];
  const remountRatios: number[] = [];
  for (let round = 0; round < WARMUP_ROUNDS + SAMPLE_ROUNDS; round += 1) {
    // Alternate which revision runs first to share warm-up and allocator effects.
    const before = baseline && round % 2 === 0 ? measureRound(baseline, paths) : undefined;
    const actual = measureRound(candidate, paths);
    const reference = before ?? (baseline && measureRound(baseline, paths));
    if (round < WARMUP_ROUNDS) continue;
    samples.push(actual);
    if (!reference) continue;
    references.push(reference);
    coldRatios.push(actual.preparedCold / reference.preparedCold);
    remountRatios.push(actual.preparedRemount / reference.preparedRemount);
  }
  const cpuMedianMs = medianTimings(samples);
  return {
    pathCount,
    cpuMedianMs,
    coldSlowdown: round((cpuMedianMs.preparedCold - cpuMedianMs.rawCold) / cpuMedianMs.rawCold),
    remountSpeedup: round((cpuMedianMs.rawRemount - cpuMedianMs.preparedRemount) / cpuMedianMs.rawRemount),
    baselineCpuMedianMs: baseline && medianTimings(references),
    preparedCpuRatios: baseline && {
      preparedCold: median(coldRatios),
      preparedRemount: median(remountRatios),
    },
  };
}

async function runGate(baseRef: string): Promise<void> {
  const baselineCommit = execFileSync(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`],
    { encoding: "utf8", timeout: 30_000 },
  ).trim();
  const baselineDir = mkdtempSync(path.join(tmpdir(), "workbench-tree-baseline-"));
  try {
    const archive = execFileSync("git", ["archive", "--format=tar.gz", baselineCommit, SOURCE_DIR], {
      timeout: 30_000,
    });
    execFileSync("tar", ["-xzf", "-", "-C", baselineDir], { input: archive, timeout: 30_000 });
    const baseline: TreeModel = await import(path.join(baselineDir, SOURCE_DIR, "tree/model.ts"));
    const results = PATH_COUNTS.map((count) => runForCount(count, baseline));
    console.log(JSON.stringify({ baselineCommit, results }, null, 2));
    const failures = results.flatMap(({ pathCount, preparedCpuRatios }) => {
      if (!preparedCpuRatios) throw new Error("Tree benchmark has no baseline timings");
      return GATED_METRICS.filter((metric) => {
        const ratio = preparedCpuRatios[metric];
        return !Number.isFinite(ratio) || ratio > BASELINE_HEADROOM;
      }).map(
        (metric) =>
          `${pathCount} paths ${metric} used ${round(preparedCpuRatios[metric])}x baseline CPU (+20% allowed)`,
      );
    });

    if (failures.length === 0) {
      console.log("bench:tree:gate: ok");
      return;
    }
    console.error("bench:tree:gate failed:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } finally {
    rmSync(baselineDir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--gate")) {
  await runGate(process.env.BENCH_TREE_BASE_REF ?? "origin/main");
} else {
  console.log(JSON.stringify({ results: PATH_COUNTS.map((count) => runForCount(count)) }, null, 2));
}
