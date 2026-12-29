import {
  ProjectTreeState,
  createSubscribable,
  type EditorDocumentAdapter,
  type LoadedDocument,
} from '../../core'
import { ProjectFiles } from '../lsp/files'
import type { ProjectSourceFile } from '../lsp/project-host'
import { typeScriptProjectPolicy } from '../lsp/typescript'
import { ProjectPaths } from '../lsp/paths'
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  getDocumentDraft,
  isDraftEntryDirty,
  subscribeDocumentDraft,
  syncDocumentDraftFromDisk,
} from '../utils/draft-store'

const paths = new ProjectPaths('/')
export const documentUri = (path: string) => paths.uri(path)
const policy = typeScriptProjectPolicy((path) => /\.[cm]?[jt]sx?$/i.test(path))

function recording() {
  const values = new Map<string, string>()
  function add(files: readonly ProjectSourceFile[]) {
    for (const file of files) values.set(file.path, file.text)
  }
  return {
    values,
    setWorkspaceFiles(files: readonly ProjectSourceFile[]) {
      values.clear()
      add(files)
    },
    upsertWorkspaceFiles: add,
    deleteWorkspaceFiles(names: readonly string[]) {
      for (const path of names) values.delete(path)
    },
  }
}

export function projectDocuments(entries: Iterable<readonly [string, string]>) {
  const disk = new Map(entries)
  const workspace = {
    list: async () => Array.from(disk.keys()),
    async read(path: string): Promise<LoadedDocument | undefined> {
      const text = disk.get(path)
      if (text === undefined) return
      return { text, revision: text, byteLength: new TextEncoder().encode(text).byteLength }
    },
  }
  const adapter: EditorDocumentAdapter = {
    getConflict: () => createSubscribable(undefined),
    loadDocument: (path) => workspace.read(path),
    saveDocument: async () => {
      throw new Error('Unexpected save')
    },
  }
  const retained = new Map<string, () => void>()
  const dirty = createSubscribable<ReadonlySet<string>>(new Set())
  function update(path: string) {
    const entry = getDocumentDraft(adapter, path)
    const next = new Set(dirty.getSnapshot())
    if (entry && (isDraftEntryDirty(entry) || entry.conflict)) next.add(path)
    else next.delete(path)
    dirty.set(next)
  }
  const docs = {
    adapter,
    workspace,
    dirty,
    paths: createSubscribable<readonly string[]>(Array.from(disk.keys())),
    treeState: createSubscribable<ProjectTreeState>(ProjectTreeState.Current),
    switching: createSubscribable(false),
    changed: createSubscribable(0),
    error(cause: unknown): void {
      throw cause
    },
    retain(path: string) {
      if (!retained.has(path))
        retained.set(
          path,
          subscribeDocumentDraft(adapter, path, () => update(path)),
        )
    },
    discard: (path: string) => discardDocumentDraft(adapter, path),
    exportText: (path: string) => getDocumentDraft(adapter, path)?.buffer.materializeFullText(),
    snapshots: () => getDirtyDocumentSnapshots(adapter),
    async sync() {
      docs.treeState.set(ProjectTreeState.Reading)
      try {
        docs.paths.set(await workspace.list())
        for (const path of retained.keys())
          syncDocumentDraftFromDisk(adapter, path, await workspace.read(path))
        docs.treeState.set(ProjectTreeState.Current)
      } catch (error) {
        docs.treeState.set(ProjectTreeState.Incomplete)
        throw error
      } finally {
        docs.changed.set((n) => n + 1)
      }
    },
  }
  return {
    workspace,
    docs,
    worker: recording(),
    disk,
    [Symbol.dispose]() {
      for (const [path, release] of retained) {
        release()
        docs.discard(path)
      }
    },
  }
}

export function fixture(entries: [string, string][] = [['main.ts', 'export const n = 1']]) {
  const source = projectDocuments(entries)
  const files = new ProjectFiles(source.docs, policy, '/', source.worker)
  return {
    ...source,
    files,
    [Symbol.dispose]() {
      files.dispose()
      source[Symbol.dispose]()
    },
  }
}
