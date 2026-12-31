import { createStringTextSnapshot, type TextSnapshot } from '@singapore-editor/core'
import { getDocumentDraft } from '../utils/draft-store'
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

export function references(
  docs: ProjectDocuments,
  files: ProjectFiles,
  targets: readonly LanguageServerDefinitionTarget[],
) {
  const snapshots = new Map<string, TextSnapshot>()
  const hits: ProjectReference[] = []
  for (const { uri, range } of targets) {
    const path = files.path(uri)
    if (!path) continue
    let snapshot = snapshots.get(path)
    if (!snapshot) {
      const entry = getDocumentDraft(docs.adapter, path)
      snapshot = entry?.hasBuffer
        ? entry.buffer.getTextSnapshot()
        : createStringTextSnapshot(files.indexed(path)!)
      snapshots.set(path, snapshot)
    }
    const hit = excerpt(snapshot, path, range)
    if (hit) hits.push(hit)
  }
  return hits
}
