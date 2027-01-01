import { useEffect, useRef, useState } from 'react'
import {
  ActivityBar,
  BarTab,
  BarTabStrip,
  CommandPalette,
  ConfirmDialog,
  createToastStore,
  DesktopSplitGrid,
  FileTypeIcon,
  Kbd,
  MobilePaneShell,
  PointContextMenu,
  SearchPanel,
  StatusBar,
  StrokeIcon,
  TitleBar,
  ToolPane,
  UnsavedChangesDialog,
  useSubscribable,
  useViewportMode,
  useWorkbenchTheme,
  WorkbenchShell,
  type ContextMenuItem,
  type SearchMatch,
  type SearchQueryOptions,
} from '@shaulavo/workbench'
import {
  DEFAULT_PANE_GEOMETRY,
  dismissSoftKeyboardOnTouchActivation,
  type ActivationFocusDecision,
  type GlobalPaneGeometry,
  type LayoutAdapter,
  type WorkbenchCommand,
  type WorkbenchPaneId,
} from '@shaulavo/workbench/core'
import {
  MarkdownComposer,
  type ComposerPresentationMode,
} from '@shaulavo/workbench/editor/composer'
import { DiffEditorView } from '@shaulavo/workbench/editor/diff'
import { EditorGroupLayout } from '@shaulavo/workbench/editor/groups'
import {
  DiagnosticPeek,
  LspStatusBadge,
  type DiagnosticPeekModel,
} from '@shaulavo/workbench/editor/lsp'
import { PreviewPane } from '@shaulavo/workbench/preview'
import { TerminalPanel } from '@shaulavo/workbench/terminal'
import { observeWorkbenchTheme, readTerminalTokenColors } from '@shaulavo/workbench/tokens'
import { baseName, FileTreeView } from '@shaulavo/workbench/tree'
import type { Terminal } from 'ghostty-webgpu'
import { ComposerIframeFixture } from './composer-iframe-fixture'
import { ProblemsFixture } from './problems-fixture'
import {
  createHarnessEditorBundle,
  createHarnessEditorLspProbe,
  HARNESS_DIFF_MODIFIED,
  HARNESS_DIFF_ORIGINAL,
  HARNESS_IMPORTED_HIGHLIGHTING,
  HARNESS_IMPORTED_THEME,
} from './editor-fixture'
import {
  createBridgedHarnessPreviewAdapter,
  createRemoteHarnessPreviewAdapter,
} from './preview-fixture'
import { createHarnessTerminalBundle } from './terminal-fixture'
import { TreeAuditFixture } from './tree-audit-fixture'
import {
  create50kScaleTree,
  createDemoIndexedTree,
  createLazyDemoTree,
  type HarnessTreeBundle,
} from './tree-fixture'

export interface HarnessAppProps {
  readonly hostKind: 'plain' | 'tailwind'
  readonly initialMode: 'light' | 'dark'
}

const harnessOptions = new URLSearchParams(window.location.search)
const editorLspModes = { off: 'off', workspace: 'workspace', custom: 'custom' } as const
const initialEditorLsp = harnessOptions.get('editor-lsp')
const importedEditorThemeEnabled = harnessOptions.has('imported-editor-theme')
const editorPersistenceEnabled = harnessOptions.has('editor-persistence')
const composerIframeEnabled = harnessOptions.has('composer-iframe')

function EditorLspObservations({
  probe,
}: {
  readonly probe: ReturnType<typeof createHarnessEditorLspProbe>
}) {
  const events = useSubscribable(probe.events)
  const diagnostics = useSubscribable(probe.diagnostics)
  return (
    <>
      <button
        type='button'
        className='wb-button'
        data-testid='editor-publish-diagnostic'
        onClick={probe.publishDiagnostic}
      >
        Publish fixture diagnostic
      </button>
      <output hidden data-testid='editor-lsp-events'>
        {JSON.stringify(events)}
      </output>
      <output hidden data-testid='editor-lsp-diagnostics'>
        {diagnostics}
      </output>
    </>
  )
}

const SAMPLE_FILES = [
  { id: 'src/App.tsx', label: 'App.tsx', tone: 'ts' },
  { id: 'src/styles.css', label: 'styles.css', tone: 'css' },
  { id: 'package.json', label: 'package.json', tone: 'json' },
  { id: 'CLAUDE.md', label: 'CLAUDE.md', tone: 'md' },
  { id: 'src/App.test.tsx', label: 'App.test.tsx', tone: 'ts' },
] as const

const SAMPLE_SEARCH_MATCHES: readonly SearchMatch[] = [
  {
    id: 'm1',
    path: 'src/App.tsx',
    line: 12,
    column: 7,
    preview: 'export function App() { return <WorkbenchShell />; }',
    matchStart: 32,
    matchLength: 14,
  },
  {
    id: 'm2',
    path: 'CLAUDE.md',
    line: 3,
    column: 1,
    preview: 'Use @shaulavo/workbench-ui and @shaulavo/workbench-icons.',
    matchStart: 4,
    matchLength: 26,
  },
]

function createInMemoryLayoutAdapter(): LayoutAdapter {
  let geometry: GlobalPaneGeometry = { ...DEFAULT_PANE_GEOMETRY }
  let mobileActivePane: WorkbenchPaneId = 'editor'
  const geometryListeners = new Set<() => void>()
  const paneListeners = new Set<() => void>()

  return {
    geometry: {
      getSnapshot: () => geometry,
      subscribe(listener) {
        geometryListeners.add(listener)
        return () => {
          geometryListeners.delete(listener)
        }
      },
    },
    setGeometry(next) {
      geometry = next
      for (const listener of geometryListeners) listener()
    },
    commitGeometry() {},
    mobileActivePane: {
      getSnapshot: () => mobileActivePane,
      subscribe(listener) {
        paneListeners.add(listener)
        return () => {
          paneListeners.delete(listener)
        }
      },
    },
    setMobileActivePane(pane) {
      mobileActivePane = pane
      for (const listener of paneListeners) listener()
    },
  }
}

function readRootTerminalBg(): string {
  const colors = readTerminalTokenColors(document.documentElement)
  return `rgb(${colors.background.r}, ${colors.background.g}, ${colors.background.b})`
}

export function HarnessApp(props: HarnessAppProps) {
  if (composerIframeEnabled) return <ComposerIframeFixture />
  if (harnessOptions.has('editor-problems')) return <ProblemsFixture />
  return <HarnessWorkspace {...props} />
}

function HarnessWorkspace({ hostKind, initialMode }: HarnessAppProps) {
  const [originalLayout] = useState(() => createInMemoryLayoutAdapter())
  const [layout, setLayout] = useState(originalLayout)
  const originalGeometry = useSubscribable(originalLayout.geometry)
  const [toastStore] = useState(() => createToastStore())
  const mobilePane = useSubscribable(layout.mobileActivePane)

  const [mode, setMode] = useState<'light' | 'dark'>(initialMode)
  const [density, setDensity] = useState<'default' | 'compact'>('default')
  const [scopedMode, setScopedMode] = useState<'light' | 'dark'>(
    initialMode === 'light' ? 'dark' : 'light',
  )
  const phoneShell = useViewportMode() === 'phone'
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [terminalCollapsed, setTerminalCollapsed] = useState(false)
  const [fixtureParams] = useState(() => new URLSearchParams(window.location.search))
  const [showExplorer, setShowExplorer] = useState(true)
  const terminalLifecycle = fixtureParams.get('terminal-lifecycle')

  const [activeTab, setActiveTab] = useState<string>(SAMPLE_FILES[0].id)
  const [sidebarView, setSidebarView] = useState<'explorer' | 'search'>('explorer')
  const [treeMode, setTreeMode] = useState<'25' | '50k' | 'lazy'>('25')
  const [treeBundle, setTreeBundle] = useState<HarnessTreeBundle>(() => createDemoIndexedTree())
  const [previewMode, setPreviewMode] = useState<'bridged' | 'remote'>('bridged')
  const [previewReplaced, setPreviewReplaced] = useState(false)
  const [bridgedPreview] = useState(() => createBridgedHarnessPreviewAdapter())
  const [replacementPreview] = useState(() => createBridgedHarnessPreviewAdapter('replacement'))
  const [remotePreview] = useState(() => createRemoteHarnessPreviewAdapter())
  const [editorBundle] = useState(() =>
    createHarnessEditorBundle({
      appPath: harnessOptions.has('editor-lsp') ? 'project/src/App.tsx' : undefined,
    }),
  )
  const [secondEditorBundle] = useState(() =>
    editorPersistenceEnabled
      ? createHarnessEditorBundle({
          appText:
            harnessOptions.get('editor-persistence') === 'missing'
              ? null
              : 'export const secondWorkspace = true;\n',
        })
      : null,
  )
  const [useSecondWorkspace, setUseSecondWorkspace] = useState(false)
  const activeEditorBundle =
    useSecondWorkspace && secondEditorBundle ? secondEditorBundle : editorBundle
  function lspProbe(mode: string | null) {
    if (mode === null || mode === editorLspModes.off) return null
    return createHarnessEditorLspProbe(editorBundle.lsp, mode === editorLspModes.custom)
  }
  const [editorLspProbe, setEditorLspProbe] = useState(() => lspProbe(initialEditorLsp))
  const [editorDisk, setEditorDisk] = useState('')
  const [showDiff, setShowDiff] = useState(false)
  const [diffMode, setDiffMode] = useState<'split' | 'stacked'>('split')
  const [showDiagnosticPeek, setShowDiagnosticPeek] = useState(false)
  const [composerText, setComposerText] = useState('')
  const [composerSubmitted, setComposerSubmitted] = useState('none')
  const [composerCommand, setComposerCommand] = useState('none')
  const [composerPresentation, setComposerPresentation] =
    useState<ComposerPresentationMode>('reveal')
  const [composerHistory, setComposerHistory] = useState<readonly string[]>([])
  const [terminalTransparent, setTerminalTransparent] = useState(false)
  const [terminalPainted, setTerminalPainted] = useState(false)
  const [terminalBundle] = useState(() =>
    createHarnessTerminalBundle(setActiveTab, terminalLifecycle === 'deferred'),
  )
  const terminalStats = useSubscribable(terminalBundle.stats)
  const [ghosttyProbe, setGhosttyProbe] = useState<string>('pending')
  const activeGhosttyRef = useRef<Terminal | null>(null)
  const [searchQuery, setSearchQuery] = useState('workbench')
  const [searchOptions, setSearchOptions] = useState<SearchQueryOptions>({
    caseSensitive: false,
    wholeWord: false,
    regex: false,
  })

  const [lastDecision, setLastDecision] = useState<string>('none')
  const [termBg, setTermBg] = useState<string>(() => readRootTerminalBg())
  const [scopedNode, setScopedNode] = useState<HTMLElement | null>(null)

  const [paletteOpen, setPaletteOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [unsavedOpen, setUnsavedOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<{
    readonly open: boolean
    readonly x: number
    readonly y: number
  }>({
    open: false,
    x: 120,
    y: 120,
  })

  const editorInputRef = useRef<HTMLTextAreaElement | null>(null)

  const rootTheme = useWorkbenchTheme(document.documentElement)
  const scopedTheme = useWorkbenchTheme(scopedNode)

  useEffect(() => {
    return observeWorkbenchTheme(document.documentElement, () => {
      setTermBg(readRootTerminalBg())
    })
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.dataset.wbColorScheme = mode
    root.classList.toggle('dark', mode === 'dark')
    if (density === 'compact') root.dataset.wbDensity = 'compact'
    else delete root.dataset.wbDensity
  }, [mode, density])

  function onTabActivate(
    tabId: string,
    decision: ActivationFocusDecision,
    triggerEl?: HTMLElement | null,
  ): void {
    setActiveTab(tabId)
    setLastDecision(`${decision.origin}:focus=${String(decision.shouldFocusEditor)}`)
    if (decision.shouldFocusEditor) {
      editorInputRef.current?.focus()
    } else {
      dismissSoftKeyboardOnTouchActivation(decision, triggerEl ?? null)
    }
  }

  const commands: readonly WorkbenchCommand[] = [
    {
      id: 'theme.toggle',
      label: 'Toggle color scheme',
      category: 'View',
      run() {
        setMode((m) => (m === 'light' ? 'dark' : 'light'))
        toastStore.push({ id: 'theme-switched', tone: 'info', title: 'Color scheme updated' })
      },
    },
    {
      id: 'toast.demo',
      label: 'Show saved notification',
      category: 'File',
      run() {
        toastStore.push({
          id: 'saved-toast',
          tone: 'success',
          title: 'Saved workspace changes',
          description: activeTab,
        })
      },
    },
    {
      id: 'dialog.confirm',
      label: 'Open delete confirmation',
      category: 'File',
      run() {
        setConfirmOpen(true)
      },
    },
  ]

  const menuItems: readonly ContextMenuItem[] = [
    {
      id: 'rename',
      label: 'Rename file',
      hint: 'F2',
      testId: 'ctx-rename',
      onSelect() {
        treeBundle.model.setDraft({ mode: 'rename', path: activeTab, text: baseName(activeTab) })
      },
    },
    {
      id: 'delete',
      label: 'Delete file',
      hint: '⌫',
      danger: true,
      separatorBefore: true,
      testId: 'ctx-delete',
      onSelect() {
        setConfirmOpen(true)
      },
    },
  ]

  function selectTreeMode(next: '25' | '50k' | 'lazy'): void {
    setTreeMode(next)
    if (next === '50k') setTreeBundle(create50kScaleTree())
    else if (next === 'lazy') setTreeBundle(createLazyDemoTree())
    else setTreeBundle(createDemoIndexedTree())
  }

  const filteredMatches = SAMPLE_SEARCH_MATCHES.filter((match) =>
    !searchQuery.trim()
      ? true
      : match.preview.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase()),
  )

  const treeAudit = new URLSearchParams(window.location.search).get('tree-audit')
  const explorerPane =
    sidebarView === 'search' ? (
      <SearchPanel
        query={searchQuery}
        onQueryChange={setSearchQuery}
        options={searchOptions}
        onOptionsChange={setSearchOptions}
        matches={filteredMatches}
        onSelectMatch={(match, decision) => {
          onTabActivate(match.path, decision)
          if (phoneShell) layout.setMobileActivePane('editor')
        }}
      />
    ) : (
      <ToolPane
        title='Explorer'
        scroll={false}
        actions={
          <div className='harness-toolbar-group'>
            <button
              type='button'
              className='harness-btn'
              data-testid='tree-mode-25'
              data-active={treeMode === '25'}
              onClick={() => selectTreeMode('25')}
            >
              25
            </button>
            <button
              type='button'
              className='harness-btn'
              data-testid='tree-mode-50k'
              data-active={treeMode === '50k'}
              onClick={() => selectTreeMode('50k')}
            >
              50k
            </button>
            <button
              type='button'
              className='harness-btn'
              data-testid='tree-mode-lazy'
              data-active={treeMode === 'lazy'}
              onClick={() => selectTreeMode('lazy')}
            >
              Lazy
            </button>
          </div>
        }
      >
        {treeAudit ? (
          <TreeAuditFixture scenario={treeAudit} />
        ) : (
          <FileTreeView
            model={treeBundle.model}
            adapter={treeBundle.adapter}
            onOpenFile={(path, decision) => {
              onTabActivate(path, decision)
              if (phoneShell) layout.setMobileActivePane('editor')
            }}
            onError={(message) => {
              toastStore.push({ id: 'tree-error', tone: 'error', title: message })
            }}
          />
        )}
      </ToolPane>
    )

  function readEditorDisk(documentId: string): void {
    void activeEditorBundle.documents.loadDocument(documentId).then((file) => {
      setEditorDisk(JSON.stringify(file))
    })
  }

  const editorPane = (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <BarTabStrip label='Sample files'>
        {SAMPLE_FILES.slice(0, 4).map((tab) => (
          <BarTab
            key={tab.id}
            active={activeTab === tab.id}
            label={tab.label}
            tone={tab.tone}
            icon={<FileTypeIcon entry={{ name: tab.id, type: 'file' }} sprite />}
            data-testid={`sample-tab-${tab.id}`}
            onActivate={(decision, event) => onTabActivate(tab.id, decision, event.currentTarget)}
          />
        ))}
      </BarTabStrip>

      <div className='harness-editor-body'>
        <div className='harness-toolbar-group'>
          <button
            type='button'
            className='wb-button'
            data-testid='open-palette'
            onClick={() => setPaletteOpen(true)}
          >
            Command palette <Kbd>⌘K</Kbd>
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='open-confirm'
            onClick={() => setConfirmOpen(true)}
          >
            Confirm dialog
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='open-unsaved'
            onClick={() => setUnsavedOpen(true)}
          >
            Unsaved dialog
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='open-context-menu'
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setContextMenu({
                open: true,
                x: Math.round(rect.left),
                y: Math.round(rect.bottom + 4),
              })
            }}
          >
            Context menu
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='simulate-keyboard'
            onClick={() => setKeyboardOpen((open) => !open)}
          >
            Soft keyboard: {keyboardOpen ? 'open' : 'closed'}
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='toggle-terminal-override'
            onClick={() => setTerminalTransparent((v) => !v)}
          >
            Term override: {terminalTransparent ? 'transparent' : 'css'}
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='enable-decckm'
            onClick={() => {
              const id = terminalBundle.adapter.activeId.getSnapshot()
              if (id) terminalBundle.enableDecckm(id)
            }}
          >
            Enable DECCKM
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='editor-split-right'
            onClick={() => editorBundle.splitActiveRight()}
          >
            Split editor
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='editor-toggle-peek'
            onClick={() => setShowDiagnosticPeek((v) => !v)}
          >
            Diagnostic peek
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='editor-trigger-conflict'
            onClick={() => activeEditorBundle.triggerConflict('src/App.tsx')}
          >
            Trigger conflict
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='editor-open-large'
            onClick={() => editorBundle.openLargeFile()}
          >
            Open &gt;2MiB file
          </button>
          <button
            type='button'
            className='wb-button'
            data-testid='editor-toggle-diff'
            onClick={() => setShowDiff((v) => !v)}
          >
            {showDiff ? 'Show editor' : 'Show diff'}
          </button>
          {showDiff ? (
            <button
              type='button'
              className='wb-button'
              data-testid='editor-diff-mode'
              onClick={() => setDiffMode((m) => (m === 'split' ? 'stacked' : 'split'))}
            >
              Diff: {diffMode}
            </button>
          ) : null}
          {initialEditorLsp === editorLspModes.off ? (
            <select
              aria-label='Language plugin'
              onChange={(event) => setEditorLspProbe(lspProbe(event.currentTarget.value))}
            >
              <option value={editorLspModes.off}>Off</option>
              <option value={editorLspModes.workspace}>Workspace</option>
              <option value={editorLspModes.custom}>Custom</option>
            </select>
          ) : null}
          {editorLspProbe ? <EditorLspObservations probe={editorLspProbe} /> : null}
          {secondEditorBundle ? (
            <>
              <button
                type='button'
                data-testid='editor-reject-save'
                onClick={activeEditorBundle.failNextSave}
              >
                Fail next save
              </button>
              <button
                type='button'
                data-testid='editor-read-disk'
                onClick={() => readEditorDisk('src/App.tsx')}
              >
                Read persisted file
              </button>
              <button
                type='button'
                data-testid='editor-change-disk'
                onClick={() =>
                  activeEditorBundle.setDiskText(
                    'src/App.tsx',
                    'export const changedOnDisk = true;\n',
                  )
                }
              >
                Change file on disk
              </button>
              <button
                type='button'
                data-testid='editor-delete-disk'
                onClick={() => activeEditorBundle.setDiskText('src/App.tsx', undefined)}
              >
                Delete file on disk
              </button>
              <button
                type='button'
                data-testid='editor-switch-workspace'
                onClick={() => {
                  if (!useSecondWorkspace) secondEditorBundle.setLoadsPaused(true)
                  setUseSecondWorkspace(!useSecondWorkspace)
                }}
              >
                Switch workspace
              </button>
              <button
                type='button'
                data-testid='editor-resume-workspace'
                onClick={() => secondEditorBundle.setLoadsPaused(false)}
              >
                Finish loading workspace
              </button>
            </>
          ) : null}
        </div>

        <div className='harness-singapore-stage'>
          {showDiff ? (
            <DiffEditorView
              path='src/App.tsx'
              mode={diffMode}
              originalText={HARNESS_DIFF_ORIGINAL}
              modifiedText={HARNESS_DIFF_MODIFIED}
            />
          ) : (
            <EditorGroupLayout
              documents={activeEditorBundle.documents}
              groups={editorBundle.groups}
              onSave={editorPersistenceEnabled ? readEditorDisk : undefined}
              extraPlugins={editorLspProbe?.plugins}
              highlighting={importedEditorThemeEnabled ? HARNESS_IMPORTED_HIGHLIGHTING : undefined}
              highlightingTheme={importedEditorThemeEnabled ? HARNESS_IMPORTED_THEME : undefined}
              renderGroupOverlay={(group) => {
                if (!showDiagnosticPeek || group.id !== 'main') return null
                const peekModel: DiagnosticPeekModel = {
                  severity: 'error',
                  message: "Type 'string' is not assignable to type 'number'.",
                  source: 'ts',
                  code: '2322',
                  geometry: {
                    kind: 'visible',
                    anchorRect: {
                      top: 48,
                      bottom: 68,
                      left: 24,
                      right: 120,
                      width: 96,
                      height: 20,
                    },
                    clipRect: { top: 0, bottom: 220, left: 0, right: 640, width: 640, height: 220 },
                  },
                  relatedInformation: [
                    {
                      label: 'Expected number here',
                      target: { path: 'src/styles.css', line: 1, column: 1 },
                    },
                  ],
                }
                return (
                  <DiagnosticPeek
                    model={peekModel}
                    onClose={() => setShowDiagnosticPeek(false)}
                    onOpenTarget={(target) => {
                      editorBundle.lsp.openLocation(target, {
                        shouldFocusEditor: true,
                        origin: 'mouse',
                      })
                    }}
                  />
                )
              }}
            />
          )}
        </div>
        {editorPersistenceEnabled ? (
          <output hidden data-testid='editor-disk'>
            {editorDisk}
          </output>
        ) : null}

        <div className='harness-composer-card'>
          <div
            className='harness-toolbar-group'
            role='group'
            aria-label='Composer presentation mode'
          >
            {(['reveal', 'visual', 'source'] as const).map((modeOption) => (
              <button
                key={modeOption}
                type='button'
                className='harness-btn'
                data-testid={`composer-mode-${modeOption}`}
                data-active={composerPresentation === modeOption}
                onClick={() => setComposerPresentation(modeOption)}
              >
                {modeOption}
              </button>
            ))}
          </div>
          <MarkdownComposer
            ariaLabel='Message'
            presentation={composerPresentation}
            mentionItems={editorBundle.mentionItems}
            slashCommands={editorBundle.slashCommands}
            promptHistory={composerHistory}
            onChange={(next) => setComposerText(next)}
            onSelectCommand={(cmd) => setComposerCommand(cmd.name)}
            onSubmit={(payload) => {
              setComposerSubmitted(`${payload.text} [${payload.mentions.join(' | ')}]`)
              setComposerHistory((prev) => prev.concat([payload.text]))
            }}
          />
          <div className='harness-well'>
            <span data-testid='composer-text-probe'>{JSON.stringify(composerText)}</span> ·{' '}
            <span data-testid='composer-submit-probe'>submitted: {composerSubmitted}</span> ·{' '}
            <span data-testid='composer-command-probe'>command: {composerCommand}</span>
          </div>
        </div>

        <div className='harness-grid'>
          <section className='harness-card'>
            <h2>Root theme tokens</h2>
            <div className='harness-well' data-testid='root-theme-probe'>
              <div>observedScheme: {rootTheme.scheme}</div>
              <div>terminalBg: {termBg}</div>
              <div data-testid='terminal-appearance-probe'>ghostty: {ghosttyProbe}</div>
              <div
                data-testid='terminal-stats-probe'
                data-painted-after-attach={terminalStats.paintedAfterAttach}
              >
                lastInput: {terminalStats.lastInput || 'none'} · detaches:{' '}
                {terminalStats.detachCount} · closes: {terminalStats.closeCount}
              </div>
            </div>
            {hostKind === 'tailwind' ? (
              <div style={{ color: 'rgb(255, 0, 255)' }}>
                <div
                  className='rounded border border-wb-border bg-wb-well p-2 text-xs text-wb-fg'
                  data-testid='tailwind-bridge-probe'
                >
                  Tailwind @theme inline bridge active
                </div>
              </div>
            ) : null}
          </section>

          <section
            ref={setScopedNode}
            className='harness-card'
            data-wb-theme-scope=''
            data-wb-color-scheme={scopedMode}
            data-testid='scoped-theme-card'
          >
            <h2>Scoped embedded theme</h2>
            <button
              type='button'
              className='harness-btn'
              data-testid='toggle-scoped-mode'
              onClick={() => setScopedMode((m) => (m === 'light' ? 'dark' : 'light'))}
            >
              Scoped mode: {scopedMode}
            </button>
            <div className='harness-well' data-testid='scoped-theme-probe'>
              scopedObserved: {scopedTheme.scheme} (rev {scopedTheme.revision})
            </div>
          </section>

          <section className='harness-card'>
            <h2>Per-activation touch focus policy</h2>
            <div data-testid='focus-decision'>{lastDecision}</div>
            <textarea
              ref={editorInputRef}
              className='harness-editor-input'
              aria-label='Mock editor input'
              data-testid='mock-editor-input'
              value={`// Active file: ${activeTab}\nexport const ok = true;\n`}
              readOnly
            />
          </section>
        </div>
      </div>
    </div>
  )

  const mountedPreview = previewReplaced ? replacementPreview : bridgedPreview
  const previewPane = (
    <PreviewPane
      adapter={previewMode === 'bridged' ? mountedPreview : remotePreview}
      initialPath={fixtureParams.get('preview-path') ?? undefined}
      toolbarActions={
        <>
          {previewMode === 'bridged' && fixtureParams.has('preview-lifecycle') ? (
            <button
              type='button'
              className='harness-btn'
              data-testid='replace-preview-adapter'
              onClick={() => setPreviewReplaced((replaced) => !replaced)}
            >
              Replace adapter
            </button>
          ) : null}
          <button
            type='button'
            className='harness-btn'
            data-testid='toggle-preview-mode'
            onClick={() => setPreviewMode((m) => (m === 'bridged' ? 'remote' : 'bridged'))}
          >
            {previewMode === 'bridged' ? 'Bridged' : 'Remote'}
          </button>
        </>
      }
    />
  )

  function syncGhosttyProbe(term: Terminal): void {
    const app = term.appearance
    const bg = app.theme.background
    const selFg = app.theme.selectionForeground
    const ansi1 = app.theme.palette[1]
    setGhosttyProbe(
      `scheme=${app.colorScheme} opacity=${app.backgroundOpacity} bg=${bg.r},${bg.g},${bg.b} selFg=${selFg.r},${selFg.g},${selFg.b} ansi1=${ansi1?.r ?? 0},${ansi1?.g ?? 0},${ansi1?.b ?? 0} font=${app.font.size}`,
    )
  }

  const terminalPane = (
    <TerminalPanel
      adapter={terminalBundle.adapter}
      keepAlive={terminalLifecycle === 'retain'}
      headerTrailing={
        terminalLifecycle === 'deferred' ? (
          <button
            type='button'
            className='harness-btn'
            data-replay-delivered={terminalStats.replayDelivered}
            data-terminal-painted={terminalPainted}
            onClick={terminalBundle.releaseAttachment}
          >
            Release attachment
          </button>
        ) : undefined
      }
      active={!phoneShell || mobilePane === 'terminal'}
      // On desktop DesktopSplitGrid's terminal geometry owns collapse; the phone shell has no grid.
      collapse={
        phoneShell
          ? { collapsed: terminalCollapsed, toggle: () => setTerminalCollapsed((c) => !c) }
          : undefined
      }
      theme={terminalTransparent ? terminalBundle.transparentOverride : undefined}
      showAccessoryBar
      onFramePainted={
        terminalLifecycle === 'deferred'
          ? () => {
              if (terminalBundle.stats.getSnapshot().replayDelivered) setTerminalPainted(true)
            }
          : undefined
      }
      onTerminalReady={(_id, term) => {
        activeGhosttyRef.current = term
        syncGhosttyProbe(term)
        term.on('appearance', () => {
          if (activeGhosttyRef.current === term) syncGhosttyProbe(term)
        })
      }}
    />
  )

  return (
    <WorkbenchShell
      colorScheme={mode}
      density={density}
      shell={phoneShell ? 'phone' : 'desktop'}
      toastStore={toastStore}
      onKeyboardInsetChange={({ open }) => setKeyboardOpen(open)}
      className='harness-root'
      data-testid='harness-ready'
      data-host-kind={hostKind}
      data-original-explorer-width={
        fixtureParams.has('splitter-lifecycle') ? originalGeometry.explorerWidthPx : undefined
      }
      data-terminal-attachments={
        terminalLifecycle === 'retain' ? JSON.stringify(terminalStats.attachments) : undefined
      }
      data-terminal-resizes={
        terminalLifecycle === 'retain' ? JSON.stringify(terminalStats.resizes) : undefined
      }
      data-terminal-detaches={
        terminalLifecycle === 'retain' ? terminalStats.detachCount : undefined
      }
      titleBar={
        <TitleBar
          leading={<strong>Workbench ({hostKind})</strong>}
          trailing={
            <div className='harness-toolbar-group'>
              {fixtureParams.has('splitter-lifecycle') ? (
                <button
                  type='button'
                  className='harness-btn'
                  onClick={() => setShowExplorer((shown) => !shown)}
                >
                  Toggle explorer fixture
                </button>
              ) : null}
              {fixtureParams.has('splitter-lifecycle') ? (
                <button
                  type='button'
                  className='harness-btn'
                  onClick={() => setLayout(createInMemoryLayoutAdapter())}
                >
                  Replace layout fixture
                </button>
              ) : null}
              <button
                type='button'
                className='harness-btn'
                data-testid='toggle-mode'
                onClick={() => setMode((m) => (m === 'light' ? 'dark' : 'light'))}
              >
                Mode: {mode}
              </button>
              <button
                type='button'
                className='harness-btn'
                data-testid='toggle-density'
                onClick={() => setDensity((d) => (d === 'default' ? 'compact' : 'default'))}
              >
                Density: {density}
              </button>
            </div>
          }
        />
      }
      activityBar={
        phoneShell ? undefined : (
          <ActivityBar
            items={[
              {
                id: 'explorer',
                label: 'Explorer',
                shortcutHint: '⌘B',
                icon: <StrokeIcon name='folder' />,
                active: sidebarView === 'explorer',
                onSelect: () => setSidebarView('explorer'),
              },
              {
                id: 'search',
                label: 'Search',
                shortcutHint: '⇧⌘F',
                icon: <StrokeIcon name='search' />,
                active: sidebarView === 'search',
                badge: filteredMatches.length,
                onSelect: () => setSidebarView('search'),
              },
            ]}
          />
        )
      }
      statusBar={
        <StatusBar
          leading={<span>{activeTab}</span>}
          trailing={
            <>
              <LspStatusBadge status={editorBundle.lspStatus} />
              <span>{mode}</span>
            </>
          }
        />
      }
      overlays={
        <>
          <CommandPalette
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            commands={commands}
            hotkeys={{ formatHint: (id) => (id === 'theme.toggle' ? '⌘⇧T' : undefined) }}
          />
          <ConfirmDialog
            open={confirmOpen}
            title='Delete file?'
            description={`Permanently delete ${activeTab}?`}
            confirmLabel='Delete'
            danger
            onConfirm={() => {
              setConfirmOpen(false)
              toastStore.push({ id: 'deleted', tone: 'warning', title: `Deleted ${activeTab}` })
            }}
            onCancel={() => setConfirmOpen(false)}
          />
          <UnsavedChangesDialog
            open={unsavedOpen}
            files={[activeTab]}
            onSave={() => {
              setUnsavedOpen(false)
              toastStore.push({ id: 'saved-close', tone: 'success', title: `Saved ${activeTab}` })
            }}
            onDiscard={() => setUnsavedOpen(false)}
            onCancel={() => setUnsavedOpen(false)}
          />
          <PointContextMenu
            open={contextMenu.open}
            x={contextMenu.x}
            y={contextMenu.y}
            items={menuItems}
            onOpenChange={(open) => setContextMenu((prev) => ({ ...prev, open }))}
          />
        </>
      }
    >
      {phoneShell ? (
        <MobilePaneShell
          activePane={mobilePane}
          onSelectPane={(pane) => layout.setMobileActivePane(pane)}
          keyboardOpen={keyboardOpen}
          panes={[
            {
              id: 'explorer',
              label: 'Files',
              icon: <StrokeIcon name='folder' />,
              content: explorerPane,
            },
            {
              id: 'editor',
              label: 'Editor',
              icon: <StrokeIcon name='file' />,
              content: editorPane,
            },
            {
              id: 'preview',
              label: 'Preview',
              icon: <StrokeIcon name='preview' />,
              content: previewPane,
            },
            {
              id: 'terminal',
              label: 'Terminal',
              icon: <StrokeIcon name='terminal' />,
              content: terminalPane,
              keepMounted: true,
            },
          ]}
        />
      ) : (
        <DesktopSplitGrid
          layout={layout}
          explorer={showExplorer ? explorerPane : undefined}
          editor={editorPane}
          preview={previewPane}
          terminal={terminalPane}
        />
      )}
    </WorkbenchShell>
  )
}
