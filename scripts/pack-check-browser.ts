import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { chromium, webkit, type Browser } from 'playwright'
import { withLoopbackServer } from './loopback-server'
import { assertPackFixturesDir, removePackFixturesDir } from './pack-fixtures'
import { argValue } from './pack-utils'
import { requireLoopback, type BrowserTestHost } from './require-loopback'

export interface PackedBrowserCheckDirs {
  readonly minReactDir: string
  readonly iconsOnlyDir: string
  readonly bareEditorDir: string
  readonly composerOnlyDir: string
  readonly fullPeerDir: string
}

/** The release record a passing pack check writes for CI's release candidate. */
export interface PackCheckRecord {
  readonly ciRunId: string | null
  readonly ciRunAttempt: string | null
  readonly workflowEvent: string | null
  readonly gitCommit: string
  readonly gitTree: string
  readonly packageName: string
  readonly packageVersion: string
  readonly tarballFile: string
  readonly verifiedSha256: string
  readonly dirty: boolean
}

/** What the install stage (`pack-check.ts`) leaves in its fixtures directory for the browser stage. */
export interface PackedFixtures {
  readonly dirs: PackedBrowserCheckDirs
  readonly record: PackCheckRecord
}

export const PACKED_FIXTURES_FILE = 'packed-fixtures.json'

interface BuiltSite {
  readonly name: string
  readonly distDir: string
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
}

function runCmd(cmd: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(
      `Command failed (${cmd} ${args.join(' ')} in ${cwd}):\n${result.stdout}\n${result.stderr}`,
    )
  }
  return result.stdout.trim()
}

function buildVitePage(
  fixtureDir: string,
  pageName: string,
  files: Readonly<Record<string, string>>,
  options?: {
    readonly useTailwind?: boolean
    readonly ssrHtml?: string
    readonly htmlAttrs?: string
  },
): BuiltSite {
  const appDir = path.join(fixtureDir, 'apps', pageName)
  const outDir = path.join(fixtureDir, 'built', pageName)
  mkdirSync(appDir, { recursive: true })
  const htmlAttrs = options?.htmlAttrs ?? ''
  const ssrHtml = options?.ssrHtml ?? ''
  writeFileSync(
    path.join(appDir, 'index.html'),
    `<!doctype html><html${htmlAttrs ? ` ${htmlAttrs}` : ''}><head><meta charset="utf-8" /></head><body><div id="root">${ssrHtml}</div><script type="module" src="/main.tsx"></script></body></html>\n`,
  )
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.join(appDir, relPath)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  const viteConfigPath = path.join(appDir, 'vite.config.ts')
  const pluginsCode = options?.useTailwind
    ? 'import tailwindcss from "@tailwindcss/vite";\nimport react from "@vitejs/plugin-react";\nexport default defineConfig({ root: __dirname, base: `./`, plugins: [tailwindcss(), react()], build: { outDir, emptyOutDir: true, target: "esnext" } });\n'
    : 'import react from "@vitejs/plugin-react";\nexport default defineConfig({ root: __dirname, base: `./`, plugins: [react()], build: { outDir, emptyOutDir: true, target: "esnext" } });\n'
  writeFileSync(
    viteConfigPath,
    `import { fileURLToPath } from "node:url";\nimport path from "node:path";\nimport { defineConfig } from "vite";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nconst outDir = ${JSON.stringify(outDir)};\n${pluginsCode}`,
  )
  runCmd('bun', ['x', '--no-install', 'vite', 'build', '--config', viteConfigPath], fixtureDir)
  return { name: pageName, distDir: outDir }
}

function createStaticServer(sites: readonly BuiltSite[]): Server {
  const siteMap = new Map(sites.map((site) => [site.name, site.distDir]))
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const [siteName, ...segments] = url.pathname.split('/').filter(Boolean)
    const dist = siteName && siteMap.get(siteName)
    if (!dist) {
      res.writeHead(404).end()
      return
    }
    const file = path.resolve(dist, segments.join('/') || 'index.html')
    if (
      path.relative(dist, file).startsWith('..') ||
      !existsSync(file) ||
      !statSync(file).isFile()
    ) {
      res.writeHead(404).end()
      return
    }
    res.setHeader('Content-Type', MIME_TYPES[path.extname(file)] ?? 'application/octet-stream')
    res.end(readFileSync(file))
  })
}

function assertCssAssetUniqueness(distDir: string): void {
  const cssFiles: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.css')) cssFiles.push(full)
    }
  }
  walk(distDir)
  if (cssFiles.length === 0) {
    throw new Error(`Tailwind fixture produced zero .css assets in ${distDir}`)
  }
  const combined = cssFiles.map((file) => readFileSync(file, 'utf8')).join('\n')
  const synStringMatches = combined.match(/--wb-syn-string\s*:/g) ?? []
  if (synStringMatches.length !== 1) {
    throw new Error(
      `Expected --wb-syn-string declaration once across emitted CSS assets, found ${synStringMatches.length} (${cssFiles.map((f) => path.basename(f)).join(', ')})`,
    )
  }
  const uiPaletteMatches = combined.match(/\.wb-palette-popup\s*\{/g) ?? []
  if (uiPaletteMatches.length !== 1) {
    throw new Error(
      `Expected .wb-palette-popup (ui.css) rule once across emitted CSS assets, found ${uiPaletteMatches.length}`,
    )
  }
}

function buildAllSites(dirs: PackedBrowserCheckDirs): readonly BuiltSite[] {
  const sites: BuiltSite[] = []

  // 1. Root `.` (named imports, zero manual CSS imports)
  sites.push(
    buildVitePage(dirs.minReactDir, 'entry-root', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { InlineRenameInput, TitleBar, WorkbenchShell } from "@shaulavo/workbench";
createRoot(document.getElementById("root")!).render(
  <WorkbenchShell colorScheme="dark" titleBar={<TitleBar leading={<span>Root</span>} />}>
    <InlineRenameInput initialValue="demo.ts" onCommit={() => {}} onCancel={() => {}} />
  </WorkbenchShell>,
);
`,
    }),
  )

  // 2. `./icons` (zero @base-ui/react, named imports, zero manual CSS imports)
  sites.push(
    buildVitePage(dirs.iconsOnlyDir, 'entry-icons', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { FileIconSprite, FileTypeIcon, StrokeIcon } from "@shaulavo/workbench/icons";
createRoot(document.getElementById("root")!).render(
  <div>
    <FileIconSprite />
    <FileTypeIcon entry={{ name: "CLAUDE.md", type: "file" }} sprite />
    <StrokeIcon name="search" />
  </div>,
);
`,
    }),
  )

  // 3. `./tree` standalone WITHOUT WorkbenchShell (proving ref-counted sprite renders icons automatically)
  sites.push(
    buildVitePage(dirs.minReactDir, 'entry-tree', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { FileTreeModel, FileTreeView } from "@shaulavo/workbench/tree";
const model = new FileTreeModel({ paths: ["src/index.ts", "CLAUDE.md"], initialExpanded: ["src"] });
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 280, height: 300 }}>
    <FileTreeView model={model} />
  </div>,
);
`,
    }),
  )

  // 4. `./preview` (named imports, zero manual CSS imports)
  sites.push(
    buildVitePage(dirs.minReactDir, 'entry-preview', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { PreviewPane } from "@shaulavo/workbench/preview";
const EMPTY_SERVERS: readonly never[] = [];
const adapter = {
  kind: "mounted" as const,
  servers: { getSnapshot: () => EMPTY_SERVERS, subscribe: () => () => {} },
  whenReady: async () => {},
  frameUrl: (p: number, path: string) => \`http://127.0.0.1:\${p}\${path}\`,
  tabUrl: (p: number, path: string) => \`http://127.0.0.1:\${p}\${path}\`,
  locate: () => undefined,
  attachFrame: () => ({ onFrameLoad: () => {}, navigate: () => {}, reload: () => {}, back: () => {}, forward: () => {}, dispose: () => {} }),
};
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 420, height: 300 }}><PreviewPane adapter={adapter} /></div>,
);
`,
    }),
  )

  // 5. `./terminal` (named imports, zero manual CSS imports)
  sites.push(
    buildVitePage(dirs.fullPeerDir, 'entry-terminal', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { TerminalPanel } from "@shaulavo/workbench/terminal";
import type { TerminalAdapter } from "@shaulavo/workbench/core";
const sessions = [{ id: "t1", title: "Packed terminal", status: "running" }] as const;
const adapter: TerminalAdapter = {
  sessions: { getSnapshot: () => sessions, subscribe: () => () => {} },
  activeId: { getSnapshot: () => "t1", subscribe: () => () => {} },
  splitId: { getSnapshot: () => undefined, subscribe: () => () => {} },
  splitPair: { getSnapshot: () => undefined, subscribe: () => () => {} },
  createSession: async () => "t1",
  closeSession: async () => {},
  selectSession: () => {},
  renameSession: () => {},
  toggleSplit: () => {},
  async attach(_id, { onEvent }) {
    onEvent({ type: "ready" });
    onEvent({ type: "output", data: "Packed terminal ready\\r\\n" });
    onEvent({ type: "replay-complete" });
    return { write: () => {}, resize: () => {}, detach: () => {} };
  },
};
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 480, height: 240 }}><TerminalPanel adapter={adapter} /></div>,
);
`,
    }),
  )

  // 6. `./editor` (bare editor peers, zero manual workbench OR Singapore CSS imports)
  sites.push(
    buildVitePage(dirs.bareEditorDir, 'entry-editor', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { EditorTabBar, CodeEditor } from "@shaulavo/workbench/editor";
import type { Editor } from "@singapore-editor/dom";
import { find } from "@singapore-editor/find";
let editor: Editor | null = null;
const NO_CONFLICT = { getSnapshot: () => undefined, subscribe: () => () => {} };
const adapter = {
  getConflict: () => NO_CONFLICT,
  loadDocument: async () => ({ id: "a.ts", path: "src/a.ts", text: "export const ok = 1;\\n", revision: "1", byteLength: 21 }),
  saveDocument: async () => ({ written: true as const, nextRevision: "2" }),
};
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 520, height: 320, display: "flex", flexDirection: "column" }}>
    <EditorTabBar groupId="g1" tabs={[{ id: "t1", documentId: "a.ts", path: "src/a.ts", label: "a.ts" }]} selectedTabId="t1" onSelectTab={() => {}} onCloseTab={() => {}} />
    <button onClick={() => editor?.get(find)?.openReplace()}>Find and replace</button>
    <CodeEditor adapter={adapter} documentId="a.ts" path="src/a.ts" onEditorReady={instance => { editor = instance }} />
  </div>,
);
`,
    }),
  )

  // 7. `./editor/groups` (pinned @dnd-kit/*, exercises drag reorder/move)
  sites.push(
    buildVitePage(dirs.fullPeerDir, 'entry-editor-groups', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { EditorGroupLayout, applyTabPlacement } from "@shaulavo/workbench/editor/groups";
const NO_CONFLICT = { getSnapshot: () => undefined, subscribe: () => () => {} };
const documents = {
  getConflict: () => NO_CONFLICT,
  loadDocument: async (id: string) => ({ id, path: id, text: \`export const file = "\${id}";\\n\`, revision: "1" }),
  saveDocument: async () => ({ written: true as const, nextRevision: "2" }),
};
let snap = {
  root: {
    kind: "split" as const,
    id: "split-1",
    axis: "horizontal" as const,
    children: [
      {
        size: 0.5,
        node: {
          kind: "group" as const,
          id: "g1",
          tabs: [{ id: "t1", documentId: "a.ts", path: "a.ts", label: "a.ts" }],
          selectedTabId: "t1",
        },
      },
      {
        size: 0.5,
        node: {
          kind: "group" as const,
          id: "g2",
          tabs: [{ id: "t2", documentId: "b.ts", path: "b.ts", label: "b.ts" }],
          selectedTabId: "t2",
        },
      },
    ] as const,
  },
  activeGroupId: "g1",
};
const listeners = new Set<() => void>();
const notify = () => { for (const fn of listeners) fn(); };
const groups = {
  groups: {
    getSnapshot: () => snap,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  },
  selectTab: (gid: string) => { snap = { ...snap, activeGroupId: gid }; notify(); },
  openDocument: () => {},
  closeTabs: () => {},
  pinTab: () => {},
  placeTab: (placement: Parameters<typeof applyTabPlacement>[1]) => {
    snap = applyTabPlacement(snap, placement);
    notify();
  },
};
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 640, height: 280 }}><EditorGroupLayout documents={documents} groups={groups} /></div>,
);
`,
    }),
  )

  // 8. `./editor/lsp` (verifies DiagnosticPeek close StrokeIcon gets icons.css)
  sites.push(
    buildVitePage(dirs.fullPeerDir, 'entry-editor-lsp', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { DiagnosticPeek, LspStatusBadge } from "@shaulavo/workbench/editor/lsp";
const READY_STATUS = { state: "ready" as const, errorCount: 0, warningCount: 0 };
const status = { getSnapshot: () => READY_STATUS, subscribe: () => () => {} };
const model = {
  severity: "error" as const,
  message: "Type mismatch",
  geometry: {
    kind: "visible" as const,
    anchorRect: { top: 40, right: 80, bottom: 60, left: 20, width: 60, height: 20 },
    clipRect: { top: 0, right: 800, bottom: 600, left: 0, width: 800, height: 600 },
  },
  relatedInformation: [],
};
createRoot(document.getElementById("root")!).render(
  <div style={{ position: "relative", width: 800, height: 600 }}>
    <LspStatusBadge status={status} />
    <DiagnosticPeek model={model} onClose={() => {}} />
  </div>,
);
`,
    }),
  )

  // 9. `./editor/composer` (named import, minimal composer peer floor, live visual Markdown + mention chip)
  sites.push(
    buildVitePage(dirs.composerOnlyDir, 'entry-editor-composer', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { MarkdownComposer } from "@shaulavo/workbench/editor/composer";
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 420 }}>
    <MarkdownComposer presentation="visual" defaultValue={"# Packed heading\\nHello @src/App.tsx"} />
  </div>,
);
`,
    }),
  )

  // 10. `./editor/diff` (named import, zero manual CSS imports)
  sites.push(
    buildVitePage(dirs.fullPeerDir, 'entry-editor-diff', {
      'main.tsx': `
import { createRoot } from "react-dom/client";
import { DiffEditorView } from "@shaulavo/workbench/editor/diff";
createRoot(document.getElementById("root")!).render(
  <div style={{ width: 520, height: 280 }}>
    <DiffEditorView originalText={"const a = 1;\\n"} modifiedText={"const a = 2;\\n"} path="src/a.ts" />
  </div>,
);
`,
    }),
  )

  // 11. Tailwind v4 utility precedence, host theme overrides, syntax tokens, and lazy tree loading
  const tailwindSite = buildVitePage(
    dirs.fullPeerDir,
    'entry-tailwind',
    {
      'app.css': `
@import "@shaulavo/workbench/layers.css";
@import "tailwindcss";
@import "@shaulavo/workbench/tailwind.css";
:root {
  --density-row-padding-x: 14px;
  --density-row-padding-y: 7px;
}

@layer workbench-app {
  [data-wb-theme="custom"] {
    --custom-well: light-dark(oklch(0.91 0.03 210), oklch(0.22 0.04 235));
    --custom-fg: light-dark(oklch(0.24 0.04 260), oklch(0.89 0.03 245));
    --custom-warn: light-dark(oklch(0.71 0.17 72), oklch(0.81 0.16 82));
    --custom-accent: light-dark(oklch(0.62 0.21 255), oklch(0.72 0.19 250));
    --wb-bg-well: var(--custom-well);
    --wb-fg: var(--custom-fg);
    --wb-warn: var(--custom-warn);
    --wb-accent: var(--custom-accent);
  }
}
`,
      'main.tsx': `
import "./app.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { InlineRenameInput, WorkbenchShell } from "@shaulavo/workbench";
import { buildWorkbenchEditorTheme } from "@shaulavo/workbench/editor";

function App() {
  const [scheme, setScheme] = useState<"light" | "dark">("light");
  const [treeLoaded, setTreeLoaded] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", scheme === "dark");
    document.documentElement.setAttribute("data-wb-color-scheme", scheme);
  }, [scheme]);

  useEffect(() => {
    void import("@shaulavo/workbench/tree").then(() => setTreeLoaded(true));
  }, []);

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__probe = {
      setScheme,
      buildTheme: (el: Element) => buildWorkbenchEditorTheme(el),
    };
  }, []);

  return (
    <WorkbenchShell theme="custom" colorScheme={scheme} data-testid="tailwind-shell" data-tree-loaded={treeLoaded ? "true" : "false"}>
      <div id="probe-well" style={{ backgroundColor: "var(--custom-well)" }} />
      <div id="probe-fg" style={{ color: "var(--custom-fg)" }} />
      <div id="probe-warn" style={{ backgroundColor: "color-mix(in oklab, var(--custom-warn) 20%, transparent)" }} />
      <div id="probe-accent" style={{ backgroundColor: "var(--custom-accent)" }} />
      <InlineRenameInput data-testid="plain-rename" initialValue="plain.ts" onCommit={() => {}} onCancel={() => {}} />
      <InlineRenameInput
        data-testid="tw-rename"
        className="bg-wb-accent h-auto border-transparent px-(--density-row-padding-x) py-(--density-row-padding-y)"
        initialValue="tw.ts"
        onCommit={() => {}}
        onCancel={() => {}}
      />
      <div
        id="syntax-host"
        style={{
          ["--wb-syn-function" as string]: "rgb(11, 22, 33)",
          ["--wb-syn-property" as string]: "rgb(44, 55, 66)",
          ["--wb-syn-attr" as string]: "rgb(77, 88, 99)",
          ["--wb-syn-variable" as string]: "rgb(110, 120, 130)",
          ["--wb-warn" as string]: "rgb(200, 140, 20)",
        }}
      />
    </WorkbenchShell>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
`,
    },
    { useTailwind: true },
  )
  assertCssAssetUniqueness(tailwindSite.distDir)
  sites.push(tailwindSite)

  // 12. Packed SSR renderToString + Playwright hydrateRoot dark-phone hydration test
  const ssrScriptPath = path.join(dirs.minReactDir, 'render-ssr.tsx')
  writeFileSync(
    ssrScriptPath,
    `
import { renderToString } from "react-dom/server";
import { WorkbenchShell, useViewportMode, useWorkbenchTheme } from "@shaulavo/workbench";
import { FileIconSprite, FileTypeIcon, StrokeIcon } from "@shaulavo/workbench/icons";
function SsrApp() {
  const viewport = useViewportMode();
  const theme = useWorkbenchTheme(null);
  return (
    <WorkbenchShell colorScheme={theme.scheme}>
      <FileIconSprite />
      <div data-testid="hydrate-state" data-viewport={viewport} data-scheme={theme.scheme}>{viewport}:{theme.scheme}</div>
      <FileTypeIcon entry={{ name: "CLAUDE.md", type: "file" }} sprite />
      <StrokeIcon name="search" />
    </WorkbenchShell>
  );
}
process.stdout.write(renderToString(<SsrApp />));
`,
  )
  const ssrHtml = runCmd('bun', [ssrScriptPath], dirs.minReactDir)
  sites.push(
    buildVitePage(
      dirs.minReactDir,
      'entry-ssr-hydrate',
      {
        'main.tsx': `
import { hydrateRoot } from "react-dom/client";
import { WorkbenchShell, useViewportMode, useWorkbenchTheme } from "@shaulavo/workbench";
import { FileIconSprite, FileTypeIcon, StrokeIcon } from "@shaulavo/workbench/icons";
function SsrApp() {
  const viewport = useViewportMode();
  const theme = useWorkbenchTheme(null);
  return (
    <WorkbenchShell colorScheme={theme.scheme}>
      <FileIconSprite />
      <div data-testid="hydrate-state" data-viewport={viewport} data-scheme={theme.scheme}>{viewport}:{theme.scheme}</div>
      <FileTypeIcon entry={{ name: "CLAUDE.md", type: "file" }} sprite />
      <StrokeIcon name="search" />
    </WorkbenchShell>
  );
}
hydrateRoot(document.getElementById("root")!, <SsrApp />);
`,
      },
      { ssrHtml, htmlAttrs: 'class="dark" data-wb-color-scheme="dark"' },
    ),
  )

  return sites
}

async function verifyEngine(browser: Browser, engineName: string, baseUrl: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const errors: string[] = []

  async function openFixture(entry: string) {
    const page = await context.newPage()
    page.on('pageerror', (error) => errors.push(`${entry} pageerror: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${entry} console.error: ${message.text()}`)
    })
    await page.goto(`${baseUrl}/${entry}/`)
    return page
  }

  try {
    // 1. `.` root entry
    const rootPage = await openFixture('entry-root')
    await rootPage.waitForSelector('.wb-inline-rename-input')
    const rootOk = await rootPage.evaluate(() => {
      const scope = document.querySelector<HTMLElement>('[data-wb-theme-scope]')!
      const bgVar = getComputedStyle(scope).getPropertyValue('--wb-bg').trim()
      const input = document.querySelector<HTMLElement>('.wb-inline-rename-input')!
      return Boolean(bgVar) && getComputedStyle(input).borderTopStyle === 'solid'
    })
    if (!rootOk) throw new Error(`[${engineName}] entry-root missing auto-imported tokens/ui CSS`)

    // 2. `./icons`
    const iconsPage = await openFixture('entry-icons')
    await iconsPage.waitForSelector('svg[data-wb-icon-sprite]', { state: 'attached' })
    await iconsPage.waitForSelector('.wb-stroke-icon')
    const iconsOk = await iconsPage.evaluate(() => {
      const stroke = document.querySelector<SVGSVGElement>('.wb-stroke-icon')!
      const icon = document.querySelector<SVGSVGElement>('.wb-icon')!
      const rect = icon.getBoundingClientRect()
      return getComputedStyle(stroke).fill === 'none' && rect.width > 0 && rect.height > 0
    })
    if (!iconsOk)
      throw new Error(`[${engineName}] entry-icons missing auto-imported icons CSS or sprite`)

    // 3. `./tree` standalone without WorkbenchShell
    const treePage = await openFixture('entry-tree')
    await treePage.waitForSelector('[data-testid="wb-tree-row-CLAUDE.md"]')
    const treeIconOk = await treePage.evaluate(() => {
      const sprite = document.body.querySelector('svg[data-wb-icon-sprite]')
      const symbol = document.getElementById('wb-file-icon-claude')
      const icon = document.querySelector<SVGSVGElement>(
        '[data-testid="wb-tree-row-CLAUDE.md"] svg.wb-icon',
      )
      const rect = icon?.getBoundingClientRect()
      return Boolean(sprite && symbol && rect && rect.width > 0 && rect.height > 0)
    })
    if (!treeIconOk) {
      throw new Error(
        `[${engineName}] entry-tree standalone failed to mount ref-counted icon sprite`,
      )
    }

    // 4. `./preview`
    const previewPage = await openFixture('entry-preview')
    await previewPage.waitForSelector('.wb-preview-pane')
    const previewDisplay = await previewPage.$eval(
      '.wb-preview-pane',
      (el) => getComputedStyle(el).display,
    )
    if (previewDisplay !== 'flex') {
      throw new Error(
        `[${engineName}] entry-preview missing preview.css (display=${previewDisplay})`,
      )
    }

    // 5. `./terminal`
    const terminalPage = await openFixture('entry-terminal')
    await terminalPage.waitForSelector('[data-wb-terminal][data-ready="true"] canvas')
    const termDisplay = await terminalPage.$eval(
      '.wb-terminal-panel',
      (el) => getComputedStyle(el).display,
    )
    if (termDisplay !== 'flex') {
      throw new Error(
        `[${engineName}] entry-terminal missing terminal.css (display=${termDisplay})`,
      )
    }

    // 6. `./editor` (Workbench + Singapore auto-imported renderer & Find CSS)
    const editorPage = await openFixture('entry-editor')
    const bareEditor = editorPage.locator(
      '[data-wb-editor][data-document-id="a.ts"][data-status="ready"]',
    )
    const surface = bareEditor.getByTestId('wb-editor-surface')
    await surface.getByText('export const ok', { exact: false }).waitFor()
    await surface.click()
    await editorPage.keyboard.type('/* packed input */')
    await bareEditor.getByText('packed input', { exact: false }).waitFor()
    await editorPage.getByRole('button', { name: 'Find and replace' }).click()
    await bareEditor.getByRole('textbox', { name: 'Replace', exact: true }).waitFor()
    const editorCssOk = await editorPage.evaluate(() => {
      const viewDisplay = getComputedStyle(document.querySelector('.wb-editor-view')!).display
      const cssText = Array.from(document.styleSheets)
        .flatMap((sheet) => {
          try {
            return Array.from(sheet.cssRules, (rule) => rule.cssText)
          } catch {
            return []
          }
        })
        .join('\n')
      const hasSingaporeRenderer = cssText.includes('--editor-z-gutter')
      const hasFindWidget = cssText.includes('.editor-find-widget')
      return viewDisplay === 'flex' && hasSingaporeRenderer && hasFindWidget
    })
    if (!editorCssOk) {
      throw new Error(
        `[${engineName}] entry-editor missing Workbench or Singapore auto-imported CSS`,
      )
    }

    // 7. `./editor/groups` (including tab drag between groups)
    const editorGroupsPage = await openFixture('entry-editor-groups')
    await editorGroupsPage.waitForSelector('.wb-editor-groups-root')
    await editorGroupsPage.waitForSelector(
      '[data-testid="wb-editor-group-g1"] [data-wb-editor][data-status="ready"]',
    )
    await editorGroupsPage.waitForSelector(
      '[data-testid="wb-editor-group-g2"] [data-wb-editor][data-status="ready"]',
    )
    const groupsDisplay = await editorGroupsPage.$eval(
      '.wb-editor-groups-root',
      (el) => getComputedStyle(el).display,
    )
    if (groupsDisplay !== 'flex') {
      throw new Error(
        `[${engineName}] entry-editor-groups missing editor.css (display=${groupsDisplay})`,
      )
    }
    const sourceTab = editorGroupsPage.locator('[data-testid="wb-editor-tab-t1"]')
    const targetGroup = editorGroupsPage.locator('[data-testid="wb-editor-group-g2"]')
    await sourceTab.waitFor({ state: 'visible' })
    await targetGroup.waitFor({ state: 'visible' })
    const srcBox = await sourceTab.boundingBox()
    const dstBox = await targetGroup.boundingBox()
    if (!srcBox || !dstBox)
      throw new Error(`[${engineName}] entry-editor-groups missing tab/group boxes`)
    const dstX = dstBox.x + dstBox.width / 2
    const dstY = dstBox.y + dstBox.height / 2
    await editorGroupsPage.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2)
    await editorGroupsPage.mouse.down()
    await editorGroupsPage.mouse.move(
      srcBox.x + srcBox.width / 2 + 12,
      srcBox.y + srcBox.height / 2,
      {
        steps: 3,
      },
    )
    await editorGroupsPage.waitForSelector('[data-testid="wb-group-drop-overlay-g2"]')
    await editorGroupsPage.mouse.move(dstX, dstY, { steps: 10 })
    await editorGroupsPage.mouse.move(dstX + 1, dstY)
    await editorGroupsPage.waitForSelector(
      '[data-testid="wb-editor-group-g2"][data-drop-over="true"]',
    )
    await editorGroupsPage.mouse.up()
    await editorGroupsPage.waitForFunction(
      () =>
        document.querySelector(
          '[data-testid="wb-editor-group-g2"] [data-testid="wb-editor-tab-t1"]',
        ) !== null,
    )

    // 8. `./editor/lsp` (DiagnosticPeek + close StrokeIcon receives icons.css)
    const editorLspPage = await openFixture('entry-editor-lsp')
    await editorLspPage.waitForSelector('.wb-diagnostic-peek')
    const lspOk = await editorLspPage.evaluate(() => {
      const peek = document.querySelector<HTMLElement>('.wb-diagnostic-peek')!
      const closeIcon = peek.querySelector<SVGSVGElement>('.wb-stroke-icon')!
      return (
        getComputedStyle(peek).position === 'absolute' &&
        getComputedStyle(closeIcon).fill === 'none'
      )
    })
    if (!lspOk) throw new Error(`[${engineName}] entry-editor-lsp missing editor.css or icons.css`)

    // 9. `./editor/composer` (CSS + live Tree-sitter Markdown heading projection + mention chip under minimal peer floor)
    const editorComposerPage = await openFixture('entry-editor-composer')
    await editorComposerPage.waitForSelector('.wb-composer')
    const composerPos = await editorComposerPage.$eval(
      '.wb-composer',
      (el) => getComputedStyle(el).position,
    )
    if (composerPos !== 'relative') {
      throw new Error(
        `[${engineName}] entry-editor-composer missing editor.css (position=${composerPos})`,
      )
    }
    const composerHeading = editorComposerPage.locator(
      '.wb-composer [role="heading"][aria-level="1"]',
    )
    await composerHeading.waitFor({ state: 'visible', timeout: 10000 })
    const composerHeadingText = (await composerHeading.textContent())?.trim()
    if (composerHeadingText !== 'Packed heading') {
      throw new Error(
        `[${engineName}] entry-editor-composer missing projected Markdown heading (text=${composerHeadingText})`,
      )
    }
    await editorComposerPage.waitForSelector('.wb-composer [data-wb-mention-chip="src/App.tsx"]')
    await editorComposerPage.getByLabel('Message').focus()
    await editorComposerPage.keyboard.insertText('Edited')
    await editorComposerPage
      .getByTestId('wb-composer-surface')
      .filter({ hasText: 'Edited' })
      .waitFor()

    // 10. `./editor/diff`
    const editorDiffPage = await openFixture('entry-editor-diff')
    await editorDiffPage.waitForSelector('.wb-diff-view')
    await editorDiffPage
      .getByTestId('wb-diff-pane-old')
      .filter({ hasText: 'const a = 1;' })
      .waitFor()
    await editorDiffPage
      .getByTestId('wb-diff-pane-new')
      .filter({ hasText: 'const a = 2;' })
      .waitFor()
    const diffDisplay = await editorDiffPage.$eval(
      '.wb-diff-view',
      (el) => getComputedStyle(el).display,
    )
    if (diffDisplay !== 'flex') {
      throw new Error(
        `[${engineName}] entry-editor-diff missing editor.css (display=${diffDisplay})`,
      )
    }

    // 11. Tailwind v4 precedence, host color overrides, and syntax token mapping
    const tailwindPage = await openFixture('entry-tailwind')
    await tailwindPage.waitForSelector('[data-testid="tailwind-shell"][data-tree-loaded="true"]')
    const twResult = await tailwindPage.evaluate(() => {
      const plain = document.querySelector<HTMLElement>('[data-testid="plain-rename"]')!
      const tw = document.querySelector<HTMLElement>('[data-testid="tw-rename"]')!
      const accentColor = getComputedStyle(document.getElementById('probe-accent')!).backgroundColor
      const twStyle = getComputedStyle(tw)
      const plainStyle = getComputedStyle(plain)
      const utilityWins =
        twStyle.backgroundColor === accentColor &&
        twStyle.paddingLeft === '14px' &&
        twStyle.paddingTop === '7px' &&
        plainStyle.borderTopStyle === 'solid' &&
        plainStyle.backgroundColor !== accentColor

      const probe = (
        window as unknown as {
          __probe: {
            setScheme: (s: 'light' | 'dark') => void
            buildTheme: (el: Element) => {
              backgroundColor: string
              foregroundColor: string
              colors?: Record<string, string>
              syntax?: Record<string, string>
            }
          }
        }
      ).__probe

      const synHost = document.getElementById('syntax-host')!
      const synTheme = probe.buildTheme(synHost)
      const syntaxOk =
        synTheme.syntax?.function === 'rgb(11, 22, 33)' &&
        synTheme.syntax?.property === 'rgb(44, 55, 66)' &&
        synTheme.syntax?.attribute === 'rgb(77, 88, 99)' &&
        synTheme.syntax?.variable === 'rgb(110, 120, 130)' &&
        (synTheme.colors?.['lsp.diagnostic.warningBackground'] ?? '').includes('rgb(200, 140, 20)')

      return { utilityWins, syntaxOk }
    })
    if (!twResult.utilityWins) {
      throw new Error(`[${engineName}] Tailwind v4 InlineRenameInput precedence check failed`)
    }
    if (!twResult.syntaxOk) {
      throw new Error(`[${engineName}] Syntax token mapping check failed`)
    }
    const evaluateSchemeColors = (): { readonly ok: boolean; readonly detail: string } => {
      const resolveColor = (cssColor: string): string => {
        const probeEl = document.createElement('div')
        probeEl.style.backgroundColor = cssColor
        document.body.appendChild(probeEl)
        const computed = getComputedStyle(probeEl).backgroundColor
        probeEl.remove()
        return computed
      }
      const shell = document.querySelector('[data-testid="tailwind-shell"]')!
      const built = (
        window as unknown as {
          __probe: {
            buildTheme: (el: Element) => {
              backgroundColor: string
              foregroundColor: string
              colors?: Record<string, string>
            }
          }
        }
      ).__probe.buildTheme(shell)
      const refWell = getComputedStyle(document.getElementById('probe-well')!).backgroundColor
      const refFg = getComputedStyle(document.getElementById('probe-fg')!).color
      const refWarn = getComputedStyle(document.getElementById('probe-warn')!).backgroundColor
      const gotBg = resolveColor(built.backgroundColor)
      const gotFg = resolveColor(built.foregroundColor)
      const gotWarn = resolveColor(built.colors?.['lsp.diagnostic.warningBackground'] ?? '')
      return {
        ok: gotBg === refWell && gotFg === refFg && gotWarn === refWarn,
        detail: `bg=${gotBg} vs ${refWell}; fg=${gotFg} vs ${refFg}; warn=${gotWarn} vs ${refWarn}`,
      }
    }
    const lightCheck = await tailwindPage.evaluate(evaluateSchemeColors)
    if (!lightCheck.ok) {
      throw new Error(`[${engineName}] Host light color matching failed: ${lightCheck.detail}`)
    }
    // Switch to dark mode and verify the same token mappings.
    await tailwindPage.evaluate(() => {
      ;(window as unknown as { __probe: { setScheme: (s: 'dark') => void } }).__probe.setScheme(
        'dark',
      )
    })
    await tailwindPage.waitForFunction(() => document.documentElement.classList.contains('dark'))
    const darkCheck = await tailwindPage.evaluate(evaluateSchemeColors)
    if (!darkCheck.ok) {
      throw new Error(`[${engineName}] Host dark color matching failed: ${darkCheck.detail}`)
    }

    if (errors.length > 0) {
      throw new Error(`[${engineName}] unexpected runtime errors:\n${errors.join('\n')}`)
    }
  } finally {
    await context.close()
  }

  // 12. Dark phone (390x844) SSR renderToString + hydrateRoot test (zero hydration warnings/errors)
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const phonePage = await phoneCtx.newPage()
  const hydrateIssues: string[] = []
  phonePage.on('pageerror', (err) => hydrateIssues.push(`pageerror: ${err.message}`))
  phonePage.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') {
      hydrateIssues.push(`console.${msg.type()}: ${msg.text()}`)
    }
  })
  try {
    await phonePage.goto(`${baseUrl}/entry-ssr-hydrate/`)
    await phonePage.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="hydrate-state"]')
      return el?.dataset.viewport === 'phone' && el?.dataset.scheme === 'dark'
    })
    const spriteCount = await phonePage.evaluate(() => {
      const sprites = document.body.querySelectorAll('svg[data-wb-icon-sprite]')
      const symbols = sprites[0]
        ? Array.from(sprites[0].querySelectorAll('symbol'), (s) => s.id)
        : []
      return {
        sprites: sprites.length,
        uniqueSymbols: new Set(symbols).size,
        totalSymbols: symbols.length,
      }
    })
    if (spriteCount.sprites !== 1 || spriteCount.uniqueSymbols !== spriteCount.totalSymbols) {
      throw new Error(
        `[${engineName}] SSR hydration sprite check failed: ${JSON.stringify(spriteCount)}`,
      )
    }
    if (hydrateIssues.length > 0) {
      throw new Error(
        `[${engineName}] dark-phone SSR hydration emitted warnings/errors:\n${hydrateIssues.join('\n')}`,
      )
    }
  } finally {
    await phoneCtx.close()
  }
}

async function runPackedBrowserChecks(dirs: PackedBrowserCheckDirs): Promise<void> {
  const sites = buildAllSites(dirs)
  await withLoopbackServer(createStaticServer(sites), async (baseUrl) => {
    for (const type of [chromium, webkit]) {
      const browser = await type.launch()
      try {
        await verifyEngine(browser, type.name(), baseUrl)
      } finally {
        await browser.close()
      }
    }
  })
}

/**
 * Browser stage of the pack check. It refuses to start on the shared host without a loopback-only
 * network, before touching the fixtures, so they stay for a run under loopback, and refuses a
 * directory the install stage did not create. Otherwise it mounts the fixtures in Chromium and
 * WebKit, writes the release record when asked, and deletes the fixtures.
 */
export async function checkPackedFixtures(
  fixturesDir: string,
  recordPath: string | undefined,
  host?: BrowserTestHost,
): Promise<void> {
  requireLoopback(host)
  assertPackFixturesDir(fixturesDir)
  try {
    const fixturesFile = path.join(fixturesDir, PACKED_FIXTURES_FILE)
    const fixtures = JSON.parse(readFileSync(fixturesFile, 'utf8')) as PackedFixtures
    await runPackedBrowserChecks(fixtures.dirs)
    if (recordPath) {
      mkdirSync(path.dirname(recordPath), { recursive: true })
      writeFileSync(recordPath, `${JSON.stringify(fixtures.record, null, 2)}\n`)
    }
    const { packageName, packageVersion } = fixtures.record
    console.log(
      `pack-check-browser: ok (${packageName}@${packageVersion}: browser mounts and hydration in Chromium & WebKit)`,
    )
  } finally {
    removePackFixturesDir(fixturesDir)
  }
}

if (import.meta.main) {
  const fixturesArg = argValue('--fixtures')
  const recordArg = argValue('--record')
  if (!fixturesArg) {
    throw new Error('Usage: bun scripts/pack-check-browser.ts --fixtures <dir> [--record <path>]')
  }
  await checkPackedFixtures(
    path.resolve(fixturesArg),
    recordArg ? path.resolve(recordArg) : undefined,
  )
}
