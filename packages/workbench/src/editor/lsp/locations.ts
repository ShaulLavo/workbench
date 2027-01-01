import { createStringTextSnapshot, type TextSnapshot } from '@singapore-editor/core'
import { getDocumentDraft } from '../utils/draft-store'
import type { LspClientWorkspace, LspDocument, LspTextSnapshot } from '@singapore-editor/lsp'
import type { LanguageServerDefinitionTarget } from '@singapore-editor/lsp/editor'
import type { ProjectDocuments, ProjectReference } from './project-host'
import type { ProjectFiles } from './files'

const previewLength = 72

function excerpt(
  snapshot: TextSnapshot,
  path: string,
  range: LanguageServerDefinitionTarget['range'],
): ProjectReference | undefined {
  const { start, end } = range
  if (start.line >= snapshot.lineCount || start.line < 0) return
  const line = snapshot.lineRange(start.line)
  const from = line.start + start.character
  if (from > line.end || from < line.start) return
  const to = end.line === start.line ? Math.min(line.end, line.start + end.character) : line.end
  if (to < from) return
  const before = snapshot.readRange(Math.max(line.start, from - previewLength), from)
  const after = snapshot.readRange(to, Math.min(line.end, to + previewLength))
  return {
    path,
    line: start.line + 1,
    column: start.character + 1,
    before: before.replace(/^\p{Surrogate}/u, '').trimStart(),
    match: snapshot.readRange(from, to),
    after: after.replace(/\p{Surrogate}$/u, '').trimEnd(),
  }
}

/** The text the language server could read when it was asked for references. */
export interface ReferenceSources {
  readonly closed: ReadonlyMap<string, string>
  readonly open: ReadonlyMap<string, LspTextSnapshot>
}

export function referenceSources(
  files: ProjectFiles,
  workspace: LspClientWorkspace | undefined,
): ReferenceSources {
  const documents = workspace?.documents ?? []
  return {
    closed: files.copyTexts(),
    open: new Map(documents.map(({ uri, textSnapshot }) => [uri, textSnapshot])),
  }
}

export function references(
  docs: ProjectDocuments,
  files: ProjectFiles,
  targets: readonly LanguageServerDefinitionTarget[],
  workspace?: LspClientWorkspace,
  sources?: ReferenceSources,
) {
  const snapshots = new Map<string, TextSnapshot | null>()
  const hits: ProjectReference[] = []
  for (const { uri, range } of targets) {
    const path = files.path(uri)
    if (!path) continue
    let snapshot = snapshots.get(path)
    if (snapshot === undefined) {
      const current = referenceSnapshot(docs, path, files, workspace?.getDocument(uri))
      const changed = current && sources && changedSince(sources, current, path, uri, files)
      snapshot = changed ? null : current
      snapshots.set(path, snapshot)
    }
    if (!snapshot) continue
    const hit = excerpt(snapshot, path, range)
    if (hit) hits.push(hit)
  }
  return hits
}

// Text that appeared after the request has nothing to compare with, so keep it.
function changedSince(
  { open, closed }: ReferenceSources,
  snapshot: TextSnapshot,
  path: string,
  uri: string,
  files: ProjectFiles,
) {
  const asked = open.get(uri) ?? files.referenceText(path, closed)
  return asked !== undefined && !sameText(snapshot, asked)
}

function sameText(snapshot: TextSnapshot, other: LspTextSnapshot | string) {
  if (snapshot === other) return true
  if (snapshot.length !== other.length) return false
  const text = typeof other === 'string' ? other : other.readRange(0, other.length)
  return snapshot.materializeFullText() === text
}

function referenceSnapshot(
  docs: ProjectDocuments,
  path: string,
  files: ProjectFiles,
  live: LspDocument | null | undefined,
) {
  const entry = getDocumentDraft(docs.adapter, path)
  if (live) {
    if (!entry?.hasBuffer) return null
    const { revision, segment } = entry.buffer.getDocumentSyncPoint()
    if (live.sourceRevision !== revision || live.sourceSegment !== segment) return null
    return entry.buffer.getTextSnapshot()
  }
  const text = files.referenceText(path)!
  if (!entry?.hasBuffer) return createStringTextSnapshot(text)
  // A retained draft can outlive didClose. Only show it if it still matches the server.
  const snapshot = entry.buffer.getTextSnapshot()
  return sameText(snapshot, text) ? snapshot : null
}
