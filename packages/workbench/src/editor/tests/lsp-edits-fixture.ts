import { onTestFinished, vi } from 'vitest'
import { createEditorBufferSession } from '@singapore-editor/core'
import { createDocumentLogicalRevisionScope } from '@singapore-editor/core/internals'
import type { ApplyWorkspaceEditRequest } from '@singapore-editor/lsp/editor'
import type { ParsedWorkspaceTextEdit, WorkspaceEditOperation } from '@singapore-editor/lsp'
import { createSubscribable, type EditorDocumentAdapter, type LoadedDocument } from '../../core'
import { TextDocument, type TextOperation } from '../lsp/edits/text'
import type { EditHost } from '../lsp/edits'
import { ProjectTreeState, type ProjectDocuments } from '../lsp/project-host'
import {
  discardDocumentDraft,
  getDirtyDocumentSnapshots,
  loadDocumentDraft,
  subscribeDocumentDraft,
  utf8ByteLength,
} from '../utils/draft-store'

export const documentUri = (path: string) => 'file:///project/' + path
export const main = 'main.ts'
export const lib = 'lib.ts'
export const version = 7
export const original = 'old + old'

export function replace(
  start: number,
  end: number,
  newText: string,
  line = 0,
): ParsedWorkspaceTextEdit {
  return {
    range: { start: { line, character: start }, end: { line, character: end } },
    newText,
  }
}

export function change(path: string, start = 0, expected: number | null = null): TextOperation {
  return {
    kind: TextDocument,
    uri: documentUri(path),
    version: expected,
    edits: [replace(start, start + 3, 'renamed')],
  }
}

function documents(index: ReadonlyMap<string, string>) {
  const disk = new Map(index)
  const workspace = {
    async read(path: string): Promise<LoadedDocument | undefined> {
      const text = disk.get(path)
      if (text === undefined) return
      return { text, revision: 'initial', byteLength: utf8ByteLength(text) }
    },
  }
  const adapter: EditorDocumentAdapter = {
    getConflict: () => createSubscribable(undefined),
    loadDocument: (path) => workspace.read(path),
    saveDocument: vi.fn<EditorDocumentAdapter['saveDocument']>(),
  }
  const retained = new Map<string, () => void>()
  const dirty = createSubscribable<ReadonlySet<string>>(new Set())
  const update = () =>
    dirty.set(new Set(getDirtyDocumentSnapshots(adapter).map((draft) => draft.documentId)))
  onTestFinished(() => {
    for (const [path, release] of retained) {
      release()
      discardDocumentDraft(adapter, path)
    }
  })
  return {
    adapter,
    workspace,
    paths: createSubscribable(Array.from(disk.keys())),
    dirty,
    switching: createSubscribable(false),
    treeState: createSubscribable(ProjectTreeState.Current),
    changed: createSubscribable(0),
    error: vi.fn<(cause: unknown) => void>(),
    retain(path) {
      if (!retained.has(path)) retained.set(path, subscribeDocumentDraft(adapter, path, update))
    },
  } satisfies ProjectDocuments
}

export async function fixture(text = original) {
  const index = new Map([
    [main, text],
    [lib, 'old'],
  ])
  const docs = documents(index)
  const editable = new Map([main, lib, 'absent.ts'].map((path) => [documentUri(path), path]))
  async function open(path: string) {
    docs.retain(path)
    return (await loadDocumentDraft(docs.adapter, path))!
  }
  const session = createEditorBufferSession((await open(main)).buffer)
  const abort = new AbortController()
  const changed: string[] = []
  const host: EditHost = {
    docs,
    current: () => true,
    changed: (paths) => changed.push(...paths),
    indexed: (path) => index.get(path),
    session: (path) => (path === main ? session : undefined),
    path: (uri) => editable.get(uri),
  }
  function request(
    operations: readonly WorkspaceEditOperation[] = [change(main, 0, version), change(lib)],
    originVersion = version,
  ): ApplyWorkspaceEditRequest {
    const point = session.buffer.getDocumentSyncPoint()
    const uri = documentUri(main)
    return {
      guard: {
        documents: [
          {
            uri,
            version: originVersion,
            textSnapshot: session.getTextSnapshot(),
            sourceRevision: point.revision,
            sourceSegment: point.segment,
          },
        ],
        isCurrent: () => session.buffer.getDocumentSyncPoint() === point,
      },
      originUri: uri,
      originVersion,
      logicalRevisionScope: createDocumentLogicalRevisionScope(),
      plan: { operations, annotations: new Map() },
      label: 'Rename old to renamed',
      serverId: 'test',
      signal: abort.signal,
      source: 'rename',
    }
  }
  return {
    docs,
    host,
    session,
    request,
    open,
    workspace: docs.workspace,
    index,
    changed,
    abort,
  }
}
