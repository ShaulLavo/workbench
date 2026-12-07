import {
  DEFAULT_PANE_GEOMETRY,
  createSubscribable,
  createIndexedTreeSource,
  type DocumentConflict,
  type EditorDocumentAdapter,
  type EditorGroupAdapter,
  type EditorGroupsSnapshot,
  type EditorTabDescriptor,
  type FileSystemAdapter,
  type GlobalPaneGeometry,
  type IndexedTreeSnapshot,
  type OptimisticTreeMutation,
  type LayoutAdapter,
  type PreviewAdapter,
  type Subscribable,
  type TerminalAdapter,
  type TerminalSessionInfo,
  type TerminalStreamEvent,
  type WorkbenchPaneId,
} from '@shaulavo/workbench/core'
import type { ComposerMentionItem, ComposerSlashCommand } from '@shaulavo/workbench/editor/composer'
import { createBridgelessPreviewController } from '@shaulavo/workbench/preview'

interface AgentMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly mentions: readonly string[]
}

export interface VibeBuilderBackend {
  readonly fs: FileSystemAdapter
  readonly documents: EditorDocumentAdapter
  readonly groups: EditorGroupAdapter
  readonly terminal: TerminalAdapter
  readonly preview: PreviewAdapter
  readonly layout: LayoutAdapter
  readonly messages: Subscribable<readonly AgentMessage[]>
  readonly mentionItems: readonly ComposerMentionItem[]
  readonly slashCommands: readonly ComposerSlashCommand[]
  submitPrompt(text: string, mentions: readonly string[]): void
}

const STARTER_FILES: Readonly<Record<string, string>> = {
  'src/App.tsx': 'export function App() {\n  return <main><h1>Vibe Starter</h1></main>;\n}\n',
  'src/routes/pricing.tsx':
    'export function Pricing() {\n  return <section>Pro plan — $19/mo</section>;\n}\n',
  'src/styles.css': 'body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; }\n',
  'package.json': '{\n  "name": "vibe-starter-app",\n  "version": "0.1.0",\n  "private": true\n}\n',
}

const tabFor = (path: string): EditorTabDescriptor => ({
  id: path,
  documentId: path,
  kind: 'file',
  path,
  label: path.slice(path.lastIndexOf('/') + 1),
  title: path,
})

/** In-memory workbench adapters for the example. */
export function createVibeBuilderBackend(): VibeBuilderBackend {
  let fileRev = 0
  const files = new Map(
    Object.entries(STARTER_FILES).map(([p, text]) => [p, { text, rev: ++fileRev }]),
  )
  const dirs = new Set<string>(['src', 'src/routes'])
  const addParents = (p: string): void => {
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i))
  }
  const buildSnap = (revision: number): IndexedTreeSnapshot => {
    const entries: { readonly path: string; readonly kind: 'file' | 'directory' }[] = []
    for (const d of dirs) entries.push({ path: d, kind: 'directory' })
    for (const p of files.keys()) entries.push({ path: p, kind: 'file' })
    return { revision, entries, loadedDirectoryPaths: new Set(['', ...dirs]) }
  }
  const tree = createIndexedTreeSource(buildSnap)
  const identities = new Map<string, string>()
  let nextIdentity = 0
  function move(from: string, to: string): OptimisticTreeMutation {
    if (files.has(to) || dirs.has(to)) throw new Error(`${to} already exists`)
    const prefix = `${from}/`
    const movedFiles = Array.from(files.entries()).filter(
      ([p]) => p === from || p.startsWith(prefix),
    )
    const movedDirs = Array.from(dirs).filter((d) => d === from || d.startsWith(prefix))
    if (movedFiles.length === 0 && movedDirs.length === 0)
      throw new Error(`${from} no longer exists`)
    const entryKind = dirs.has(from) ? 'directory' : 'file'
    addParents(to)
    for (const [p, e] of movedFiles) {
      identities.delete(p)
      files.delete(p)
      files.set(to + p.slice(from.length), e)
    }
    for (const d of movedDirs) {
      identities.delete(d)
      dirs.delete(d)
      dirs.add(to + d.slice(from.length))
    }
    return { kind: 'move', moves: [{ from, to, entryKind }] }
  }
  function remove(path: string, identity?: string): OptimisticTreeMutation {
    if (identity !== undefined && identities.get(path) !== identity) {
      throw new Error(`${path} changed since it was selected for deletion`)
    }
    const prefix = `${path}/`
    for (const key of files.keys()) if (key === path || key.startsWith(prefix)) files.delete(key)
    for (const dir of dirs) if (dir === path || dir.startsWith(prefix)) dirs.delete(dir)
    for (const key of identities.keys())
      if (key === path || key.startsWith(prefix)) identities.delete(key)
    return { kind: 'delete', path }
  }
  const fs: FileSystemAdapter = {
    workspaceId: 'vibe-builder',
    writable: createSubscribable(true),
    listFiles: async () => Array.from(files.keys()),
    readText: async (p) => files.get(p)?.text,
    createFile: async (p, content = '', options) => {
      if (files.has(p) || dirs.has(p)) throw new Error(`${p} already exists`)
      const text = typeof content === 'string' ? content : new TextDecoder().decode(content)
      addParents(p)
      files.set(p, { text, rev: ++fileRev })
      tree.publishEdits([{ kind: 'create', path: p, entryKind: 'file' }], options)
    },
    createDirectory: async (p, options) => {
      if (files.has(p) || dirs.has(p)) throw new Error(`${p} already exists`)
      addParents(p)
      dirs.add(p)
      tree.publishEdits([{ kind: 'create', path: p, entryKind: 'directory' }], options)
    },
    move: async (moves, options) => tree.commit(moves, ({ from, to }) => move(from, to), options),
    remove: async (p, options) => tree.publishEdits([remove(p)], options),
    checkedDelete: {
      async getIdentities(paths) {
        return new Map(
          paths.flatMap((path): [string, string][] => {
            if (!files.has(path) && !dirs.has(path)) return []
            const identity = identities.get(path) ?? String(++nextIdentity)
            identities.set(path, identity)
            return [[path, identity]]
          }),
        )
      },
      remove: async (targets, options) =>
        tree.commit(targets, ({ path, identity }) => remove(path, identity), options),
    },
    indexed: tree.indexed,
  }
  const noConflict = createSubscribable<DocumentConflict | undefined>(undefined)
  const documents: EditorDocumentAdapter = {
    getConflict: () => noConflict,
    loadDocument: async (id) => {
      const e = files.get(id)
      return e ? { text: e.text, revision: String(e.rev), byteLength: e.text.length } : undefined
    },
    saveDocument: async (id, text, expected) => {
      const e = files.get(id)
      const currentRevision = e && String(e.rev)
      if (expected !== currentRevision)
        return { written: false, currentText: e?.text, currentRevision }
      if (dirs.has(id)) throw new Error(`${id} is a directory`)
      const rev = ++fileRev
      files.set(id, { text, rev })
      if (!e) {
        addParents(id)
        tree.publishEdits([{ kind: 'create', path: id, entryKind: 'file' }])
      }
      return { written: true, nextRevision: String(rev) }
    },
  }
  const groupsState = createSubscribable<EditorGroupsSnapshot>({
    activeGroupId: 'main',
    root: {
      kind: 'group',
      id: 'main',
      tabs: [tabFor('src/App.tsx'), tabFor('src/styles.css')],
      selectedTabId: 'src/App.tsx',
    },
  })
  const setMain = (tabs: readonly EditorTabDescriptor[], selectedTabId: string | null): void =>
    groupsState.set({
      activeGroupId: 'main',
      root: { kind: 'group', id: 'main', tabs, selectedTabId },
    })
  const getTabs = (): readonly EditorTabDescriptor[] => {
    const r = groupsState.getSnapshot().root
    return r.kind === 'group' ? r.tabs : []
  }
  const groups: EditorGroupAdapter = {
    groups: groupsState,
    selectTab: (_g, tabId) => setMain(getTabs(), tabId),
    openDocument: (id) => {
      const tabs = getTabs()
      setMain(tabs.some((t) => t.id === id) ? tabs : tabs.concat([tabFor(id)]), id)
    },
    closeTabs: (_g, ids) => {
      const drop = new Set(ids)
      const next = getTabs().filter((t) => !drop.has(t.id))
      setMain(next, next[0]?.id ?? null)
    },
    pinTab: () => undefined,
    placeTab: () => undefined,
  }
  const termListeners = new Set<(event: TerminalStreamEvent) => void>()
  const sessions = createSubscribable<readonly TerminalSessionInfo[]>([
    { id: 'sandbox-1', title: 'sandbox', status: 'running' },
  ])
  const activeId = createSubscribable<string | undefined>('sandbox-1')
  const terminal: TerminalAdapter = {
    sessions,
    activeId,
    splitId: createSubscribable<string | undefined>(undefined),
    splitPair: createSubscribable<readonly [string, string] | undefined>(undefined),
    createSession: async () => 'sandbox-1',
    closeSession: async () => undefined,
    selectSession: (id) => activeId.set(id),
    renameSession: (id, title) =>
      sessions.set(sessions.getSnapshot().map((s) => (s.id === id ? { ...s, title } : s))),
    toggleSplit: () => undefined,
    attach: async (_id, { onEvent }) => {
      termListeners.add(onEvent)
      onEvent({ type: 'ready', restoredHistory: true })
      onEvent({
        type: 'replay',
        data: '\x1b[32msandbox\x1b[0m $ dev server listening on :3000\r\n$ ',
      })
      onEvent({ type: 'replay-complete' })
      return {
        write: (data) => onEvent({ type: 'output', data: data === '\r' ? '\r\n$ ' : data }),
        resize: () => undefined,
        detach: () => void termListeners.delete(onEvent),
      }
    },
  }
  const reloadListeners = new Set<() => void>()
  const frameUrl = (port: number, path: string): string =>
    `/remote-preview.html?port=${port}&path=${encodeURIComponent(path)}`
  const preview: PreviewAdapter = {
    kind: 'remote',
    servers: createSubscribable([{ port: 3000, label: 'sandbox' }]),
    whenReady: async () => undefined,
    frameUrl,
    tabUrl: frameUrl,
    locate: () => undefined,
    attachFrame: (frame, port, onEvent, o) =>
      createBridgelessPreviewController({
        frame,
        port,
        initialPath: o?.initialPath,
        frameUrl,
        onEvent,
      }),
    onReloadNeeded: (fn) => (reloadListeners.add(fn), () => void reloadListeners.delete(fn)),
  }
  const geometry = createSubscribable<GlobalPaneGeometry>({
    ...DEFAULT_PANE_GEOMETRY,
    explorerWidthPx: 220,
    previewFraction: 0.34,
    terminalHeightPx: 180,
  })
  const mobilePane = createSubscribable<WorkbenchPaneId>('editor')
  const layout: LayoutAdapter = {
    geometry,
    setGeometry: geometry.set,
    commitGeometry: () => undefined,
    mobileActivePane: mobilePane,
    setMobileActivePane: mobilePane.set,
  }
  const messages = createSubscribable<readonly AgentMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Ready. Mention files with @ or pick a / command.',
      mentions: [],
    },
  ])
  const mentionItems: readonly ComposerMentionItem[] = Array.from(files.keys(), (path) => ({
    id: path,
    path,
    label: tabFor(path).label,
    detail: path,
  }))
  const slashCommands: readonly ComposerSlashCommand[] = [
    { id: 'fix', name: 'fix', description: 'Fix diagnostics', insertText: 'Fix issues in ' },
    {
      id: 'deploy',
      name: 'deploy',
      description: 'Refresh preview',
      insertText: 'Deploy preview for ',
    },
  ]
  return {
    fs,
    documents,
    groups,
    terminal,
    preview,
    layout,
    messages,
    mentionItems,
    slashCommands,
    submitPrompt(text, mentions) {
      const seq = messages.getSnapshot().length + 1
      const summary = mentions.length > 0 ? mentions.join(', ') : 'workspace'
      const next: readonly AgentMessage[] = [
        { id: `u-${seq}`, role: 'user', text, mentions },
        {
          id: `a-${seq}`,
          role: 'assistant',
          text: `Applied request for ${summary}: "${text}"`,
          mentions,
        },
      ]
      messages.set(messages.getSnapshot().concat(next))
      for (const fn of termListeners) fn({ type: 'output', data: `\r\n[agent] ${summary}\r\n$ ` })
      for (const fn of reloadListeners) fn()
    },
  }
}
