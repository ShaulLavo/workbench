import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = process.cwd()

/** Runs a command with its stdout sent to stderr, so this script's stdout carries only the result. */
function runQuiet(cmd: string, args: readonly string[]): void {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: ['inherit', process.stderr, 'inherit'] })
  if (result.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}) with status ${result.status}`)
  }
}

/** Runs a command and returns its stdout. */
function runCapture(cmd: string, args: readonly string[]): string {
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: ['inherit', 'pipe', 'inherit'],
    encoding: 'utf8',
  })
  if (result.status !== 0) {
    throw new Error(`Command failed (${cmd} ${args.join(' ')}) with status ${result.status}`)
  }
  return result.stdout.trim()
}

// Packs the release candidate, then installs and checks its fixtures, which needs the registry.
// Prints only the fixtures directory, for `pack-check-browser.ts --fixtures`.
const candidateDir = mkdtempSync(path.join(os.tmpdir(), 'workbench-verify-pack-candidate-'))
try {
  runQuiet('bun', ['scripts/pack-release.ts', '--out-dir', candidateDir, '--allow-dirty'])
  const manifestPath = path.join(candidateDir, 'candidate-manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    readonly tarballFile: string
  }
  const tarballPath = path.join(candidateDir, manifest.tarballFile)
  runQuiet('bun', ['x', '--no-install', 'standards', 'publint', tarballPath])
  const fixturesDir = runCapture('bun', [
    'scripts/pack-check.ts',
    '--tarball',
    tarballPath,
    '--manifest',
    manifestPath,
  ])
  console.log(fixturesDir)
} finally {
  rmSync(candidateDir, { recursive: true, force: true })
}
