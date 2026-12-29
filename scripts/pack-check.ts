import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { argValue, run } from './pack-utils'
import type { CandidateManifest } from './pack-release'
import { PACKED_FIXTURES_FILE, type PackedFixtures } from './pack-check-browser'
import { createPackFixturesDir, removePackFixturesDir } from './pack-fixtures'
import { readPackage, verifyDependencyLicenses, verifyPackedNotices } from './package-licenses'
import { readChunkGraph } from './packed-chunks'

const ROOT = process.cwd()
const ALL_JS_SUBPATHS = [
  '@shaulavo/workbench',
  '@shaulavo/workbench/split',
  '@shaulavo/workbench/core',
  '@shaulavo/workbench/tokens',
  '@shaulavo/workbench/icons/core',
  '@shaulavo/workbench/icons',
  '@shaulavo/workbench/tree/model',
  '@shaulavo/workbench/tree',
  '@shaulavo/workbench/terminal',
  '@shaulavo/workbench/preview',
  '@shaulavo/workbench/editor',
  '@shaulavo/workbench/editor/groups',
  '@shaulavo/workbench/editor/lsp',
  '@shaulavo/workbench/editor/composer',
  '@shaulavo/workbench/editor/diff',
] as const

const REQUIRED_CSS_EXPORTS = [
  '@shaulavo/workbench/layers.css',
  '@shaulavo/workbench/reset.css',
  '@shaulavo/workbench/tailwind.css',
] as const

const SHARED_EDITOR_RUNTIMES = [
  '@shaulavo/hotkeys',
  '@singapore-editor/core',
  '@singapore-editor/dom',
  '@singapore-editor/highlighting',
  '@singapore-editor/react',
  '@singapore-editor/textbuffer',
  '@singapore-editor/tree-sitter',
]

function collectBunStorePackages(bunStore: string, pkgName: string, found: Set<string>): void {
  for (const entry of readdirSync(bunStore)) {
    const candidate = path.join(bunStore, entry, 'node_modules', pkgName, 'package.json')
    if (existsSync(candidate)) found.add(realpathSync(path.dirname(candidate)))
  }
}

function findPhysicalPackageDirs(nodeModulesDir: string, pkgName: string): Set<string> {
  const found = new Set<string>()
  const bunStore = path.join(nodeModulesDir, '.bun')
  if (existsSync(bunStore)) collectBunStorePackages(bunStore, pkgName, found)
  const top = path.join(nodeModulesDir, pkgName, 'package.json')
  if (existsSync(top)) found.add(realpathSync(path.dirname(top)))
  return found
}

function assertAbsentPackages(
  nodeModulesDir: string,
  label: string,
  packages: readonly string[],
): void {
  for (const pkg of packages) {
    if (findPhysicalPackageDirs(nodeModulesDir, pkg).size !== 0) {
      throw new Error(`${label} unexpectedly installed ${pkg}`)
    }
  }
}

function assertInstalledVersions(
  nodeModulesDir: string,
  label: string,
  expected: Readonly<Record<string, string | undefined>>,
): void {
  for (const [name, version] of Object.entries(expected)) {
    const installed = readPackage(path.join(nodeModulesDir, name))
    if (installed.manifest.version !== version) {
      throw new Error(`${label} expected ${name}@${version}, got ${installed.manifest.version}`)
    }
  }
}

function assertSingletons(nodeModulesDir: string, packages: Iterable<string>): void {
  for (const singleton of packages) {
    const copies = findPhysicalPackageDirs(nodeModulesDir, singleton).size
    if (copies !== 1) throw new Error(`Expected 1 deduplicated ${singleton}, got ${copies}`)
  }
}

function validateArgsAndManifest(): {
  readonly tarballPath: string
  readonly manifest: CandidateManifest
  readonly verifiedSha256: string
} {
  const tarballArg = argValue('--tarball')
  const manifestArg = argValue('--manifest')
  if (!tarballArg || !manifestArg) {
    throw new Error('Usage: bun scripts/pack-check.ts --tarball <path> --manifest <path>')
  }
  const tarballPath = path.resolve(ROOT, tarballArg)
  const manifestPath = path.resolve(ROOT, manifestArg)
  if (!existsSync(tarballPath)) throw new Error(`Tarball not found: ${tarballPath}`)
  if (!existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`)

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as CandidateManifest
  const verifiedSha256 = createHash('sha256').update(readFileSync(tarballPath)).digest('hex')
  if (verifiedSha256 !== manifest.sha256) {
    throw new Error(
      `Tarball SHA-256 mismatch: expected ${manifest.sha256}, computed ${verifiedSha256}`,
    )
  }
  if (path.basename(tarballPath) !== manifest.tarballFile) {
    throw new Error(
      `Tarball filename mismatch: manifest expects ${manifest.tarballFile}, got ${path.basename(tarballPath)}`,
    )
  }

  const pkgManifest = JSON.parse(
    readFileSync(path.join(ROOT, 'packages/workbench/package.json'), 'utf8'),
  ) as { readonly name: string; readonly version: string }
  if (
    manifest.packageName !== pkgManifest.name ||
    manifest.packageVersion !== pkgManifest.version
  ) {
    throw new Error(
      `Manifest package ${manifest.packageName}@${manifest.packageVersion} mismatches packages/workbench/package.json (${pkgManifest.name}@${pkgManifest.version})`,
    )
  }

  if (!manifest.dirty) {
    const headCommit = run('git', ['rev-parse', 'HEAD'], ROOT)
    const headTree = run('git', ['rev-parse', 'HEAD^{tree}'], ROOT)
    if (manifest.gitCommit !== headCommit || manifest.gitTree !== headTree) {
      throw new Error(
        `Clean manifest git metadata (${manifest.gitCommit}/${manifest.gitTree}) mismatches HEAD (${headCommit}/${headTree})`,
      )
    }
  }

  const listing = run('tar', ['-tzf', tarballPath], path.dirname(tarballPath)).split('\n')
  for (const required of [
    'package/LICENSE',
    'package/NOTICE',
    'package/THIRD_PARTY_NOTICES.txt',
    'package/package.json',
  ]) {
    if (!listing.includes(required)) {
      throw new Error(`Tarball missing required file ${required}`)
    }
  }
  if (
    listing.some((file) => /node_modules\/(?:react|@base-ui\/react|@singapore-editor)\b/.test(file))
  ) {
    throw new Error('Tarball unexpectedly bundled react, @base-ui/react, or @singapore-editor')
  }

  return {
    tarballPath,
    manifest,
    verifiedSha256,
  }
}

function scanRelativeSpecifiers(filePath: string): readonly string[] {
  const source = readFileSync(filePath, 'utf8')
  const matches: string[] = []
  const re = /(?:from|import)\s*(?:\(\s*)?["'](\.[^"']+)["']/g
  let match = re.exec(source)
  while (match) {
    if (match[1]) matches.push(match[1])
    match = re.exec(source)
  }
  return matches
}

function resolveRelativeTarget(current: string, spec: string, isDts: boolean): string {
  const resolvedBase = path.resolve(path.dirname(current), spec)
  if (isDts) return resolvedBase.replace(/\.js$/, '.d.ts')
  return existsSync(resolvedBase) ? resolvedBase : `${resolvedBase}.js`
}

function enqueuePortableSpecifiers(
  distDir: string,
  current: string,
  isDts: boolean,
  queue: string[],
): void {
  for (const spec of scanRelativeSpecifiers(current)) {
    if (spec.endsWith('.css')) {
      throw new Error(
        `Portable tree/model graph unexpectedly imported CSS: ${spec} from ${current}`,
      )
    }
    const target = resolveRelativeTarget(current, spec, isDts)
    const relFromDist = path.relative(distDir, target).replaceAll(path.sep, '/')
    if (relFromDist === 'core/index.js' || relFromDist === 'core/index.d.ts') {
      throw new Error(`Portable tree/model graph must not reach ${relFromDist} (from ${current})`)
    }
    if (existsSync(target)) queue.push(target)
  }
}

function verifyTransitiveTreeModelPortability(pkgRoot: string): void {
  const distDir = path.join(pkgRoot, 'dist')
  const checkGraph = (entryRel: string, isDts: boolean): void => {
    const visited = new Set<string>()
    const queue = [path.join(distDir, entryRel)]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      enqueuePortableSpecifiers(distDir, current, isDts, queue)
      const source = readFileSync(current, 'utf8')
      if (/\bfrom\s+["']react(?:\/[^"']*)?["']/.test(source)) {
        throw new Error(`Portable tree/model graph must not reference react: ${current}`)
      }
    }
  }
  checkGraph('tree/model.js', false)
  checkGraph('tree/model.d.ts', true)
}

function assertNoHeadlessRuntimeSpecs(entry: string, specs: ReadonlySet<string>): void {
  for (const spec of specs) {
    if (
      spec === 'react' ||
      spec.startsWith('react/') ||
      spec.endsWith('.css') ||
      spec.startsWith('@tanstack/')
    ) {
      throw new Error(`Headless entry ${entry} must not import ${spec}`)
    }
  }
}

function assertExternalizedSpecs(
  entry: string,
  specs: ReadonlySet<string>,
  mustContain: readonly string[],
): void {
  const specList = Array.from(specs)
  for (const expected of mustContain) {
    const ok = specList.some((s) => s === expected || s.startsWith(`${expected}/`))
    if (!ok) {
      throw new Error(
        `Entry ${entry} must keep ${expected} externalized (got: ${specList.join(', ')})`,
      )
    }
  }
}

function assertNoOptionalSurfaceSpecs(entry: string, specs: ReadonlySet<string>): void {
  for (const spec of specs) {
    if (
      spec === 'ghostty-webgpu' ||
      spec.startsWith('ghostty-webgpu/') ||
      spec.startsWith('@singapore-editor/') ||
      spec.startsWith('@dnd-kit/')
    ) {
      throw new Error(`${entry} must not import ${spec}`)
    }
  }
}

function verifyDistExternalImports(pkgRoot: string): void {
  const { dependencies, peerDependencies } = readPackage(pkgRoot).manifest
  const declared = Object.assign({}, dependencies, peerDependencies)
  const graph = readChunkGraph(path.join(pkgRoot, 'dist'))

  const collectTransitiveSpecs = (entry: string): Set<string> => {
    const specs = new Set(graph(entry).flatMap((chunk) => Array.from(chunk.specifiers)))
    for (const spec of specs) {
      if (spec.startsWith('.')) continue
      const [scope, name] = spec.split('/')
      const pkg = spec.startsWith('@') ? `${scope}/${name}` : scope
      if (!pkg || !Object.hasOwn(declared, pkg)) {
        throw new Error(`${entry} imports undeclared dependency ${spec}`)
      }
    }
    return specs
  }

  for (const spec of collectTransitiveSpecs('split.js')) {
    if (!spec.startsWith('.')) throw new Error('Unexpected runtime dependency in split.js: ' + spec)
  }

  for (const headless of ['core/index.js', 'tokens/index.js', 'icons/core.js', 'tree/model.js']) {
    assertNoHeadlessRuntimeSpecs(headless, collectTransitiveSpecs(headless))
  }

  for (const [entry, mustContain] of [
    ['index.js', ['react', '@base-ui/react']],
    ['icons/index.js', ['react']],
    ['tree/index.js', ['react']],
    ['preview/index.js', ['react']],
    ['terminal/index.js', ['react', 'ghostty-webgpu', 'ghostty-webgpu/hotkeys']],
    [
      'editor/index.js',
      [
        'react',
        '@singapore-editor/core',
        '@singapore-editor/dom',
        '@singapore-editor/find',
        '@singapore-editor/gutters',
        '@singapore-editor/highlighting',
        '@singapore-editor/lexical',
        '@singapore-editor/react',
      ],
    ],
    ['editor/groups/index.js', ['react', '@dnd-kit/core', '@dnd-kit/sortable']],
    [
      'editor/lsp/index.js',
      ['react', '@singapore-editor/lsp', '@singapore-editor/core', '@singapore-editor/textbuffer'],
    ],
    [
      'editor/composer/index.js',
      ['react', '@singapore-editor/highlighting', '@singapore-editor/markdown'],
    ],
    ['editor/diff/index.js', ['react', '@singapore-editor/diff']],
  ] as const) {
    assertExternalizedSpecs(entry, collectTransitiveSpecs(entry), mustContain)
  }

  for (const nonTermEntry of ['index.js', 'tree/index.js', 'preview/index.js']) {
    assertNoOptionalSurfaceSpecs(nonTermEntry, collectTransitiveSpecs(nonTermEntry))
  }

  const editor = graph('editor/index.js')
  if (
    !editor.some(
      ({ sources, specifiers }) =>
        sources.some((source) => source.endsWith('/editor/code-editor.tsx')) &&
        specifiers.has('react/compiler-runtime'),
    )
  ) {
    throw new Error('Packed CodeEditor chunk is missing React Compiler output')
  }
  const editorSpecs = collectTransitiveSpecs('editor/index.js')
  for (const forbidden of [
    '@dnd-kit/core',
    '@singapore-editor/diff',
    '@singapore-editor/markdown',
    '@singapore-editor/lsp',
  ]) {
    if (
      Array.from(editorSpecs).some((spec) => spec === forbidden || spec.startsWith(`${forbidden}/`))
    ) {
      throw new Error(`editor/index.js must not reach optional subpath dependency ${forbidden}`)
    }
  }
}

function packageFloor(name: string, range: string): string {
  const match = range.match(/^\^?(\d+\.\d+\.\d+)$/)
  if (!match?.[1]) throw new Error(`Expected an exact version or caret floor for ${name}: ${range}`)
  return match[1]
}

function verifyDomFreeImports(cwd: string, entries: readonly string[]): void {
  const script = path.join(cwd, 'import-without-dom.ts')
  writeFileSync(
    script,
    `
function assertNoDom() {
  if (typeof document !== "undefined" || typeof window !== "undefined") throw new Error("Expected a DOM-free runtime");
}
assertNoDom();
for (const entry of ${JSON.stringify(entries)}) {
  const exported = await import(entry);
  if (!Object.keys(exported).length) throw new Error("No exports for " + entry);
  assertNoDom();
}
`,
  )
  run('bun', [script], cwd)
}

function runTsc(
  cwd: string,
  tsconfigName: string,
  config: Record<string, unknown>,
  entryFiles: Readonly<Record<string, string>>,
): void {
  for (const [name, content] of Object.entries(entryFiles)) {
    writeFileSync(path.join(cwd, name), content)
  }
  const tsconfigPath = path.join(cwd, tsconfigName)
  writeFileSync(tsconfigPath, JSON.stringify(config, null, 2))
  const tscBin = path.join(ROOT, 'node_modules/.bin/tsc')
  run(tscBin, ['-p', tsconfigPath, '--noEmit'], cwd)
}

const { tarballPath, manifest, verifiedSha256 } = validateArgsAndManifest()

const rootManifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
  readonly workspaces: { readonly catalog: Readonly<Record<string, string>> }
  readonly devDependencies: Readonly<Record<string, string>>
}
const catalog = rootManifest.workspaces.catalog
const catalogPin = (name: string): string => {
  const version = catalog[name] ?? rootManifest.devDependencies[name]
  if (!version) throw new Error(`Missing root catalog pin for ${name}`)
  return version
}

// Installed here on the real network; `pack-check-browser.ts` mounts them later under loopback.
const fixturesDir = createPackFixturesDir()
const tempRoot = fixturesDir
const standaloneDir = path.join(tempRoot, 'fixture-standalone')
const minReactDir = path.join(tempRoot, 'fixture-min-react')
const iconsOnlyDir = path.join(tempRoot, 'fixture-icons-only')
const bareEditorDir = path.join(tempRoot, 'fixture-bare-editor')
const composerOnlyDir = path.join(tempRoot, 'fixture-composer-only')
const fullPeerDir = path.join(tempRoot, 'fixture-full-peers')
const fullRuntimeDir = path.join(tempRoot, 'fixture-full-runtime')
for (const dir of [
  standaloneDir,
  minReactDir,
  iconsOnlyDir,
  bareEditorDir,
  composerOnlyDir,
  fullPeerDir,
  fullRuntimeDir,
]) {
  mkdirSync(dir, { recursive: true })
}

try {
  // Fixture A: Standalone React-free, DOM-free, notice-file, createRequire().resolve(), Node + Bun import
  writeFileSync(
    path.join(standaloneDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pack-consumer-standalone',
        private: true,
        type: 'module',
        dependencies: { '@shaulavo/workbench': `file:${tarballPath}` },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], standaloneDir)

  const standaloneNm = path.join(standaloneDir, 'node_modules')
  assertAbsentPackages(standaloneNm, 'Standalone fixture', [
    'react',
    'react-dom',
    '@base-ui/react',
    'ghostty-webgpu',
    '@singapore-editor/core',
    '@dnd-kit/core',
    '@tanstack/react-virtual',
  ])
  if (findPhysicalPackageDirs(standaloneNm, '@shaulavo/hotkeys').size !== 1) {
    throw new Error('Expected 1 deduplicated @shaulavo/hotkeys in standalone fixture')
  }

  const installedPkgRoot = realpathSync(path.join(standaloneNm, '@shaulavo/workbench'))
  verifyPackedNotices(installedPkgRoot)
  verifyDependencyLicenses(installedPkgRoot)
  const declaredPeers = readPackage(installedPkgRoot).manifest.peerDependencies ?? {}
  const peerFloor = Object.fromEntries(
    Object.entries(declaredPeers).map(([name, range]) => [name, packageFloor(name, range)]),
  )

  verifyTransitiveTreeModelPortability(installedPkgRoot)
  verifyDistExternalImports(installedPkgRoot)

  // Resolver-only createRequire().resolve() + CSS exports + Node & Bun ESM imports
  const headlessRuntimeCheck = `
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import * as core from "@shaulavo/workbench/core";
import * as tokens from "@shaulavo/workbench/tokens";
import * as iconsCore from "@shaulavo/workbench/icons/core";
import * as treeModel from "@shaulavo/workbench/tree/model";
if (!tokens.parseCssColor || !core.resolveActivationFocus || !core.createReplayGate) process.exit(1);
if (iconsCore.resolveFileIconName("CLAUDE.md") !== "claude") process.exit(1);
if (typeof treeModel.FileTreeModel !== "function" || typeof treeModel.bindFileSystemAdapter !== "function") process.exit(1);
const req = createRequire(process.cwd() + "/package.json");
for (const spec of ${JSON.stringify(ALL_JS_SUBPATHS)}) {
  const resolved = req.resolve(spec);
  if (!resolved.includes("/dist/")) throw new Error("createRequire.resolve did not land in /dist/ for " + spec + ": " + resolved);
}
for (const css of ${JSON.stringify(REQUIRED_CSS_EXPORTS)}) {
  const resolved = req.resolve(css);
  if (!existsSync(resolved)) throw new Error("Missing CSS export: " + css);
}
if (!existsSync(req.resolve("@shaulavo/workbench/THIRD_PARTY_NOTICES.txt"))) {
  throw new Error("Missing THIRD_PARTY_NOTICES.txt export");
}
`
  run('node', ['--input-type=module', '-e', headlessRuntimeCheck], standaloneDir)
  run('bun', ['-e', headlessRuntimeCheck], standaloneDir)

  // Gate 2a: DOM-free portable .d.ts (Bundler AND strict NodeNext, lib: ["ES2024"], types: [])
  const domFreeCheckCode = `
import {
  FileTreeModel,
  bindFileSystemAdapter,
  prepareFileTreeInput,
  type DirEntry,
  type DirectoryLoadState,
  type EntryKind,
  type FileTreeGitState,
  type FileTreeSourceAdapter,
  type GitStatusCode,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
} from "@shaulavo/workbench/tree/model";
import {
  FILE_ICON_EXTENSIONS,
  FILE_ICON_FILE_NAMES,
  FILE_ICON_RULES,
  resolveFileIconName,
  type FileIconRule,
} from "@shaulavo/workbench/icons/core";
export type PortableCheck = [
  DirEntry,
  DirectoryLoadState,
  EntryKind,
  FileTreeGitState,
  FileTreeSourceAdapter,
  GitStatusCode,
  IndexedTreePatch,
  IndexedTreeSnapshot,
  FileIconRule,
];
export const portableValues = [
  FileTreeModel,
  bindFileSystemAdapter,
  prepareFileTreeInput,
  FILE_ICON_EXTENSIONS,
  FILE_ICON_FILE_NAMES,
  FILE_ICON_RULES,
  resolveFileIconName,
];
`
  for (const [name, mod, res] of [
    ['tsconfig.domfree.bundler.json', 'ESNext', 'bundler'],
    ['tsconfig.domfree.nodenext.json', 'NodeNext', 'NodeNext'],
  ] as const) {
    runTsc(
      standaloneDir,
      name,
      {
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          lib: ['ES2024'],
          types: [],
          module: mod,
          moduleResolution: res,
        },
        include: ['check-domfree.ts'],
      },
      { 'check-domfree.ts': domFreeCheckCode },
    )
  }

  // Gate 2b: React-free DOM-typed check (Bundler AND strict NodeNext, zero React installed)
  const reactFreeDomCode = `
import {
  resolveActivationFocus,
  createReplayGate,
  type EditorGroupTreeNode,
  type EntryKind,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type Space,
  type PreviewFrameController,
  type LspServerStatus,
} from "@shaulavo/workbench/core";
import { parseCssColor, observeWorkbenchTheme, resolveColorScheme } from "@shaulavo/workbench/tokens";
export type CoreDomCheck = [
  EditorGroupTreeNode,
  EntryKind,
  IndexedTreePatch,
  IndexedTreeSnapshot,
  Space,
  PreviewFrameController,
  LspServerStatus,
];
export const coreDomValues = [
  resolveActivationFocus,
  createReplayGate,
  parseCssColor,
  observeWorkbenchTheme,
  resolveColorScheme,
];
`
  for (const [name, mod, res] of [
    ['tsconfig.core.bundler.json', 'ESNext', 'bundler'],
    ['tsconfig.core.nodenext.json', 'NodeNext', 'NodeNext'],
  ] as const) {
    runTsc(
      standaloneDir,
      name,
      {
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          lib: ['ESNext', 'DOM', 'DOM.Iterable'],
          types: [],
          module: mod,
          moduleResolution: res,
        },
        include: ['check-core-dom.ts'],
      },
      { 'check-core-dom.ts': reactFreeDomCode },
    )
  }

  // Fixture B: Minimum-peer React root check (zero @tanstack/react-virtual, zero ghostty/singapore/dnd-kit)
  writeFileSync(
    path.join(minReactDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pack-consumer-min-react',
        private: true,
        type: 'module',
        dependencies: {
          '@shaulavo/workbench': `file:${tarballPath}`,
          '@base-ui/react': catalogPin('@base-ui/react'),
          react: catalogPin('react'),
          'react-dom': catalogPin('react-dom'),
        },
        devDependencies: {
          '@types/react': catalogPin('@types/react'),
          '@types/react-dom': catalogPin('@types/react-dom'),
          '@vitejs/plugin-react': catalogPin('@vitejs/plugin-react'),
          typescript: catalogPin('typescript'),
          vite: catalogPin('vite'),
        },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], minReactDir)
  if (
    findPhysicalPackageDirs(path.join(minReactDir, 'node_modules'), '@tanstack/react-virtual')
      .size !== 0
  ) {
    throw new Error('Minimum-peer React fixture unexpectedly installed @tanstack/react-virtual')
  }
  runTsc(
    minReactDir,
    'tsconfig.min-react.json',
    {
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        jsx: 'react-jsx',
        lib: ['ESNext', 'DOM', 'DOM.Iterable'],
        types: ['vite/client'],
        module: 'ESNext',
        moduleResolution: 'bundler',
      },
      include: ['check-min-react.tsx'],
    },
    {
      'check-min-react.tsx': `
import { useRef } from "react";
import {
  VirtualList,
  WorkbenchShell,
  useViewportMode,
  useWorkbenchTheme,
  type VirtualListHandle,
  type VirtualListMeasurement,
  type InlineRenameInputProps,
  type RenderErrorFallbackProps,
  type SearchMatch,
  type SearchQueryOptions,
} from "@shaulavo/workbench";
export function MinReactCheck(props: {
  readonly cache: readonly VirtualListMeasurement[];
  readonly rename?: InlineRenameInputProps;
  readonly fallback?: RenderErrorFallbackProps;
  readonly match?: SearchMatch;
  readonly query?: SearchQueryOptions;
}) {
  const ref = useRef<VirtualListHandle | null>(null);
  const vp = useViewportMode();
  const theme = useWorkbenchTheme(null);
  return (
    <WorkbenchShell shell={vp} colorScheme={theme.scheme}>
      <VirtualList
        ref={ref}
        items={["a", "b"]}
        getKey={(x) => x}
        initialMeasurementsCache={props.cache}
        renderRow={(x) => <div>{x}</div>}
      />
    </WorkbenchShell>
  );
}
`,
    },
  )

  // Fixture B2: Icons-only zero-@base-ui/react fixture
  writeFileSync(
    path.join(iconsOnlyDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pack-consumer-icons-only',
        private: true,
        type: 'module',
        dependencies: {
          '@shaulavo/workbench': `file:${tarballPath}`,
          react: catalogPin('react'),
          'react-dom': catalogPin('react-dom'),
        },
        devDependencies: {
          '@vitejs/plugin-react': catalogPin('@vitejs/plugin-react'),
          vite: catalogPin('vite'),
        },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], iconsOnlyDir)
  if (
    findPhysicalPackageDirs(path.join(iconsOnlyDir, 'node_modules'), '@base-ui/react').size !== 0
  ) {
    throw new Error('Icons-only fixture unexpectedly installed @base-ui/react')
  }

  // Fixture C: Bare editor without optional groups, diff, markdown, or LSP peers
  writeFileSync(
    path.join(bareEditorDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pack-consumer-bare-editor',
        private: true,
        type: 'module',
        dependencies: {
          '@shaulavo/workbench': `file:${tarballPath}`,
          '@base-ui/react': catalogPin('@base-ui/react'),
          '@shaulavo/hotkeys': catalogPin('@shaulavo/hotkeys'),
          '@singapore-editor/core': catalogPin('@singapore-editor/core'),
          '@singapore-editor/dom': catalogPin('@singapore-editor/dom'),
          '@singapore-editor/find': catalogPin('@singapore-editor/find'),
          '@singapore-editor/gutters': catalogPin('@singapore-editor/gutters'),
          '@singapore-editor/highlighting': catalogPin('@singapore-editor/highlighting'),
          '@singapore-editor/lexical': catalogPin('@singapore-editor/lexical'),
          '@singapore-editor/react': catalogPin('@singapore-editor/react'),
          react: catalogPin('react'),
          'react-dom': catalogPin('react-dom'),
        },
        devDependencies: {
          '@vitejs/plugin-react': catalogPin('@vitejs/plugin-react'),
          vite: catalogPin('vite'),
        },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], bareEditorDir)
  const editorNodeModules = path.join(bareEditorDir, 'node_modules')
  assertSingletons(
    editorNodeModules,
    SHARED_EDITOR_RUNTIMES.concat('@singapore-editor/find', '@singapore-editor/lexical'),
  )
  assertAbsentPackages(editorNodeModules, 'Bare editor fixture', [
    '@dnd-kit/core',
    '@dnd-kit/sortable',
    '@dnd-kit/utilities',
    '@singapore-editor/lsp',
    '@singapore-editor/markdown',
    'ghostty-webgpu',
  ])
  if (existsSync(path.join(bareEditorDir, 'node_modules/@singapore-editor/diff'))) {
    throw new Error('Bare editor fixture unexpectedly exposed @singapore-editor/diff at top level')
  }

  // Fixture C2: Composer-only minimal peers at the declared peer floor (no UI/diff/LSP/terminal peers)
  writeFileSync(
    path.join(composerOnlyDir, 'package.json'),
    JSON.stringify(
      {
        name: 'pack-consumer-composer-only',
        private: true,
        type: 'module',
        dependencies: {
          '@shaulavo/workbench': `file:${tarballPath}`,
          '@shaulavo/hotkeys': catalogPin('@shaulavo/hotkeys'),
          '@singapore-editor/core': peerFloor['@singapore-editor/core'],
          '@singapore-editor/dom': peerFloor['@singapore-editor/dom'],
          '@singapore-editor/highlighting': peerFloor['@singapore-editor/highlighting'],
          '@singapore-editor/markdown': peerFloor['@singapore-editor/markdown'],
          '@singapore-editor/react': peerFloor['@singapore-editor/react'],
          react: peerFloor.react,
          'react-dom': peerFloor['react-dom'],
        },
        devDependencies: {
          '@vitejs/plugin-react': catalogPin('@vitejs/plugin-react'),
          vite: catalogPin('vite'),
        },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], composerOnlyDir)
  const composerNodeModules = path.join(composerOnlyDir, 'node_modules')
  assertSingletons(composerNodeModules, SHARED_EDITOR_RUNTIMES)
  assertInstalledVersions(composerNodeModules, 'Composer-only fixture', {
    '@singapore-editor/core': peerFloor['@singapore-editor/core'],
    '@singapore-editor/dom': peerFloor['@singapore-editor/dom'],
    '@singapore-editor/highlighting': peerFloor['@singapore-editor/highlighting'],
    '@singapore-editor/markdown': peerFloor['@singapore-editor/markdown'],
    '@singapore-editor/react': peerFloor['@singapore-editor/react'],
    react: peerFloor.react,
    'react-dom': peerFloor['react-dom'],
  })
  assertAbsentPackages(composerNodeModules, 'Composer-only fixture', [
    '@base-ui/react',
    '@dnd-kit/core',
    '@dnd-kit/sortable',
    '@dnd-kit/utilities',
    '@singapore-editor/find',
    '@singapore-editor/gutters',
    '@singapore-editor/lexical',
    '@singapore-editor/lsp',
    '@singapore-editor/plugin-ui',
    'ghostty-webgpu',
  ])
  if (existsSync(path.join(composerOnlyDir, 'node_modules/@singapore-editor/diff'))) {
    throw new Error(
      'Composer-only fixture unexpectedly exposed @singapore-editor/diff at top level',
    )
  }
  // Fixture D: Full consumer at the declared peer floor, with Tailwind v4.
  const fullRuntimeManifest = {
    name: 'pack-consumer-full-peers',
    private: true,
    type: 'module',
    dependencies: {
      '@shaulavo/workbench': `file:${tarballPath}`,
      ...peerFloor,
      '@shaulavo/hotkeys': catalogPin('@shaulavo/hotkeys'),
    },
  }
  writeFileSync(
    path.join(fullRuntimeDir, 'package.json'),
    JSON.stringify(fullRuntimeManifest, null, 2),
  )
  run('bun', ['install', '--linker=isolated'], fullRuntimeDir)
  const dependencyCount = verifyDependencyLicenses(
    path.join(fullRuntimeDir, 'node_modules/@shaulavo/workbench'),
  )

  writeFileSync(
    path.join(fullPeerDir, 'package.json'),
    JSON.stringify(
      {
        ...fullRuntimeManifest,
        devDependencies: {
          '@tailwindcss/vite': catalogPin('@tailwindcss/vite'),
          '@types/react': catalogPin('@types/react'),
          '@types/react-dom': catalogPin('@types/react-dom'),
          '@vitejs/plugin-react': catalogPin('@vitejs/plugin-react'),
          tailwindcss: catalogPin('tailwindcss'),
          typescript: catalogPin('typescript'),
          vite: catalogPin('vite'),
        },
      },
      null,
      2,
    ),
  )
  run('bun', ['install', '--linker=isolated'], fullPeerDir)
  const fullNodeModules = path.join(fullPeerDir, 'node_modules')
  assertInstalledVersions(fullNodeModules, 'Full fixture', peerFloor)
  assertSingletons(fullNodeModules, new Set(Object.keys(peerFloor).concat(SHARED_EDITOR_RUNTIMES)))

  verifyDomFreeImports(bareEditorDir, ['@shaulavo/workbench/editor'])
  verifyDomFreeImports(composerOnlyDir, ['@shaulavo/workbench/editor/composer'])
  verifyDomFreeImports(fullPeerDir, ALL_JS_SUBPATHS)

  // Gate 2d: Full import inventory typecheck against the published entry points
  runTsc(
    fullPeerDir,
    'tsconfig.inventory.json',
    {
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        jsx: 'react-jsx',
        lib: ['ESNext', 'DOM', 'DOM.Iterable'],
        types: ['vite/client'],
        module: 'ESNext',
        moduleResolution: 'bundler',
      },
      include: ['check-inventory.tsx'],
    },
    {
      'check-inventory.tsx': `
import {
  WorkbenchShell,
  DesktopSplitGrid,
  MobilePaneShell,
  ToolPane,
  TitleBar,
  StatusBar,
  InlineRenameInput,
  VirtualList,
  useSubscribable,
  useViewportMode,
  useWorkbenchTheme,
  focusPane,
  type InlineRenameInputProps,
  type RenderErrorFallbackProps,
  type SearchMatch,
  type SearchQueryOptions,
} from "@shaulavo/workbench";
import {
  createDerivedSubscribable,
  createHotkeyAdapter,
  isDetachedDocumentId,
  originalDocumentPath,
  type HotkeyAdapterOptions,
  type SubscribableSnapshots,
  type TerminalPaneState,
  type WorkbenchCommand,
  type WorkbenchPaneId,
  type GlobalPaneGeometry,
  type Space,
  type EditorGroupTreeNode,
  type EntryKind,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type DocumentId,
  type GroupId,
  type TabId,
  type TabPlacement,
  type EditorGroupsSnapshot,
  type EditorTabDescriptor,
  type LoadedDocument,
  type OpenDocumentOptions,
  type DocumentConflict,
  type WriteOutcome,
  type TerminalSessionInfo,
  type TerminalSessionStatus,
  type TerminalSavedScroll,
  type PreviewFrameController,
  type PreviewServerInfo,
  type LspServerStatus,
} from "@shaulavo/workbench/core";
import {
  FILE_ICON_EXTENSIONS,
  FILE_ICON_FILE_NAMES,
  FileIconSprite,
  FileTypeIcon,
  StrokeIcon,
  type FileIconRule,
} from "@shaulavo/workbench/icons";
import {
  FileTreeModel,
  FileTreeView,
  isSameOrInside,
  uploadItemsFromDrop,
  uploadItemsFromFiles,
  type FileTreeGitState,
  type FileTreeKeyboardCommand,
  type FileTreeViewHandle,
} from "@shaulavo/workbench/tree";
import {
  TerminalPanel,
  TerminalView,
  TerminalAccessoryBar,
  TERMINAL_KEYS,
  controlKeyFor,
  type TerminalCollapseControl,
  type TerminalKey,
} from "@shaulavo/workbench/terminal";
import { PreviewPane } from "@shaulavo/workbench/preview";
import {
  CodeEditor,
  EditorWorkbench,
  EditorTabBar,
  MI_CODE_UNITS,
  type CodeEditorProps,
  type EditorRevealTarget,
  type EditorSessionAttachment,
} from "@shaulavo/workbench/editor";
import { EditorGroupLayout } from "@shaulavo/workbench/editor/groups";
import {
  DiagnosticPeek,
  LspStatusBadge,
  type DiagnosticPeekClientRect,
  type DiagnosticPeekPlacement,
  LanguageProject,
  Problems,
  notifyProjectFileChanges,
  type WorkbenchLspBindings,
} from "@shaulavo/workbench/editor/lsp";
import { MarkdownComposer } from "@shaulavo/workbench/editor/composer";
import { DiffEditorView } from "@shaulavo/workbench/editor/diff";

export type AllConsumerTypes = [
  InlineRenameInputProps,
  RenderErrorFallbackProps,
  SearchMatch,
  SearchQueryOptions,
  WorkbenchCommand,
  WorkbenchPaneId,
  GlobalPaneGeometry,
  Space,
  EditorGroupTreeNode,
  EntryKind,
  IndexedTreePatch,
  IndexedTreeSnapshot,
  DocumentId,
  GroupId,
  TabId,
  TabPlacement,
  EditorGroupsSnapshot,
  EditorTabDescriptor,
  LoadedDocument,
  OpenDocumentOptions,
  DocumentConflict,
  WriteOutcome,
  HotkeyAdapterOptions,
  SubscribableSnapshots<[]>,
  TerminalPaneState,
  TerminalSessionInfo,
  TerminalSessionStatus,
  PreviewFrameController,
  PreviewServerInfo,
  LspServerStatus,
  FileIconRule,
  FileTreeGitState,
  FileTreeKeyboardCommand,
  FileTreeViewHandle,
  TerminalKey,
  TerminalCollapseControl,
  TerminalSavedScroll,
  CodeEditorProps,
  EditorRevealTarget,
  EditorSessionAttachment,
  DiagnosticPeekClientRect,
  DiagnosticPeekPlacement,
  WorkbenchLspBindings,
];

export const allConsumerValues = [
  LanguageProject,
  Problems,
  notifyProjectFileChanges,
  WorkbenchShell,
  DesktopSplitGrid,
  MobilePaneShell,
  ToolPane,
  TitleBar,
  StatusBar,
  InlineRenameInput,
  VirtualList,
  useSubscribable,
  useViewportMode,
  useWorkbenchTheme,
  focusPane,
  createDerivedSubscribable,
  createHotkeyAdapter,
  isDetachedDocumentId,
  originalDocumentPath,
  FILE_ICON_EXTENSIONS,
  FILE_ICON_FILE_NAMES,
  FileIconSprite,
  FileTypeIcon,
  StrokeIcon,
  FileTreeModel,
  FileTreeView,
  isSameOrInside,
  uploadItemsFromDrop,
  uploadItemsFromFiles,
  TerminalPanel,
  TerminalView,
  TerminalAccessoryBar,
  TERMINAL_KEYS,
  controlKeyFor,
  PreviewPane,
  CodeEditor,
  EditorWorkbench,
  EditorTabBar,
  MI_CODE_UNITS,
  EditorGroupLayout,
  DiagnosticPeek,
  LspStatusBadge,
  MarkdownComposer,
  DiffEditorView,
];
`,
    },
  )

  const fixtures: PackedFixtures = {
    dirs: { minReactDir, iconsOnlyDir, bareEditorDir, composerOnlyDir, fullPeerDir },
    record: {
      ciRunId: manifest.ciRunId,
      ciRunAttempt: manifest.ciRunAttempt,
      workflowEvent: manifest.workflowEvent,
      gitCommit: manifest.gitCommit,
      gitTree: manifest.gitTree,
      packageName: manifest.packageName,
      packageVersion: manifest.packageVersion,
      tarballFile: manifest.tarballFile,
      verifiedSha256,
      dirty: manifest.dirty,
    },
  }
  writeFileSync(
    path.join(fixturesDir, PACKED_FIXTURES_FILE),
    `${JSON.stringify(fixtures, null, 2)}\n`,
  )

  console.error(
    `pack-check: ok (${manifest.packageName}@${manifest.packageVersion} sha256=${verifiedSha256.slice(0, 12)}: ${dependencyCount} dependency licenses + DOM-free imports + peer floors and singletons)`,
  )
  // The only stdout line: the fixtures directory for `pack-check-browser.ts --fixtures`.
  console.log(fixturesDir)
} catch (error) {
  removePackFixturesDir(fixturesDir)
  throw error
}
