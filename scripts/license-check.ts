import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { generateApprovedGlyphs } from '../packages/workbench/scripts/icon-generator'
import {
  EXCLUDED_VSCODE_ICON_SOURCES,
  FILE_ICON_GLYPHS,
  FILE_ICON_MANIFEST,
  type FileIconGlyphName,
} from '../packages/workbench/src/icons/core'

import { readPackage, verifyNoticeContents } from './package-licenses'

const ROOT = process.cwd()
const SCAN_DIRS = ['packages', 'scripts', 'apps', 'examples']
const IGNORED = new Set(['node_modules', 'dist', '.turbo', 'playwright-report', 'test-results'])
const FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'Apache-2.0 header', re: /\bApache-2\.0\b/i },
  { label: 'LICENSE-pierre reference', re: /\bLICENSE-pierre\b/i },
  { label: 'CC-BY license reference', re: /\bCC-BY(?:-4\.0)?\b/i },
  { label: 'Pierre fork marker', re: /Modified for Platform from Pierre/i },
]
const violations: string[] = []

function checkForbiddenPatterns(full: string, text: string): void {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.re.test(text)) {
      violations.push(`${path.relative(ROOT, full)}: matched forbidden ${pattern.label}`)
    }
  }
}

function compareGeneratedGlyphs(): void {
  const expectedGlyphs = generateApprovedGlyphs()
  for (const key of Object.keys(expectedGlyphs) as FileIconGlyphName[]) {
    const committed = FILE_ICON_GLYPHS[key]
    const expected = expectedGlyphs[key]
    if (
      !committed ||
      committed.viewBox !== expected.viewBox ||
      committed.paths !== expected.paths
    ) {
      violations.push(
        `Workbench icons: committed glyph "${key}" does not match validated output from approved inputs`,
      )
    }
  }
}

function scanSource(dir: string): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      scanSource(full)
      continue
    }
    if (
      [
        'license-check.ts',
        'package-licenses.ts',
        'audit-gates.test.ts',
        'THIRD_PARTY_NOTICES.txt',
      ].includes(entry.name)
    )
      continue
    if (!/\.(?:ts|tsx|css|json|md|html|svg)$|^(?:LICENSE|NOTICE)$/i.test(entry.name)) continue
    const text = readFileSync(full, 'utf8')
    checkForbiddenPatterns(full, text)
  }
}

function checkIconManifestAndPayload(): void {
  const excluded = new Set<string>(EXCLUDED_VSCODE_ICON_SOURCES)
  const manifestKeys = new Set(Object.keys(FILE_ICON_MANIFEST))
  const generatedKeys = new Set(Object.keys(FILE_ICON_GLYPHS))

  for (const key of generatedKeys) {
    if (!manifestKeys.has(key)) {
      violations.push(
        `Workbench icons: generated glyph "${key}" is missing from approved FILE_ICON_MANIFEST`,
      )
    }
  }
  for (const key of manifestKeys) {
    if (!generatedKeys.has(key)) {
      violations.push(
        `Workbench icons: approved glyph "${key}" is missing from generated FILE_ICON_GLYPHS`,
      )
    }
  }
  for (const [name, spec] of Object.entries(FILE_ICON_MANIFEST)) {
    if (spec.source === 'vscode-icons' && excluded.has(spec.sourceName)) {
      violations.push(
        `Workbench icons: forbidden @pierre/vscode-icons glyph "${spec.sourceName}" in manifest (${name})`,
      )
    }
  }
  if (FILE_ICON_MANIFEST.claude.source === 'vscode-icons') {
    violations.push('Workbench icons: claude glyph must not be sourced from @pierre/vscode-icons')
  }

  // Re-generate from pinned inputs with strict SVG tag/attribute/reference validation and compare exact payloads.
  try {
    compareGeneratedGlyphs()
  } catch (error) {
    violations.push(
      `Workbench icons: SVG validation failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

for (const dir of SCAN_DIRS) scanSource(path.join(ROOT, dir))

const workbench = path.join(ROOT, 'packages/workbench')
for (const dir of [
  ROOT,
  workbench,
  path.join(ROOT, 'apps/harness'),
  path.join(ROOT, 'examples/vibe-builder'),
]) {
  const manifest = readPackage(dir).manifest
  if (manifest.license !== 'MIT') violations.push(`${manifest.name}: expected the MIT license`)
}
checkIconManifestAndPayload()
verifyNoticeContents(workbench, [])

if (violations.length > 0) {
  console.error('license-check failed:')
  for (const item of violations) console.error(`  - ${item}`)
  process.exit(1)
}

console.log(
  `license-check: ok (source notices and ${Object.keys(FILE_ICON_MANIFEST).length} validated icon glyphs)`,
)
