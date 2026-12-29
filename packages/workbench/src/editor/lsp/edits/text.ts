import {
  applyBatchToPieceTable,
  createDocumentTextSnapshot,
  normalizeLineEndings,
  normalizeSelectionSet,
  pieceTableSnapshotsHaveSameText,
  resolveSelection,
  type DocumentTextSnapshot,
  type PieceTableSnapshot,
  type TextBufferEditTarget,
  type TextEdit,
} from '@singapore-editor/core'
import { DocumentEditChain, selectionRangeWithAffinity } from '@singapore-editor/core/internals'
import type {
  ParsedWorkspacePosition,
  ParsedWorkspaceTextEdit,
  WorkspaceEditOperation,
} from '@singapore-editor/lsp'
import { retainPieceTableSnapshot, snapBatchEditRanges } from '@singapore-editor/textbuffer'

export const TextDocument = 'text-document'
export type TextOperation = Extract<WorkspaceEditOperation, { kind: typeof TextDocument }>
type TextFile = Pick<TextBufferEditTarget, 'expectedSnapshot' | 'sourceView'> & {
  path: string
  operations: readonly TextOperation[]
}
type Batch = readonly TextEdit[]

// Interactive position lookups clamp to the last row or column. A server edit
// must refer to an actual UTF-16 boundary on this exact version of the line.
function offset(snapshot: DocumentTextSnapshot, { line, character }: ParsedWorkspacePosition) {
  if (!Number.isSafeInteger(line) || line < 0 || line >= snapshot.lineCount)
    throw new Error('The edit refers to an invalid line.')
  const { start, end } = snapshot.lineRange(line)
  if (!Number.isSafeInteger(character) || character < 0 || character > end - start)
    throw new Error('The edit refers to an invalid column.')
  return start + character
}

function checkAnnotations(
  sorted: readonly (TextEdit & { annotationId?: string })[],
  snapped: Batch,
) {
  if (sorted.length === snapped.length) return
  // Repairing a split surrogate can widen a range over its neighbour.
  let group: TextEdit | undefined
  let annotationId: string | undefined
  let index = 0
  for (const edit of sorted) {
    if (!group || edit.from >= group.to) {
      group = snapped[index++]
      annotationId = edit.annotationId
      continue
    }
    if (edit.annotationId !== annotationId)
      throw new Error('The edit would merge changes with different annotations.')
  }
}

function batch(snapshot: PieceTableSnapshot, edits: readonly ParsedWorkspaceTextEdit[]) {
  const text = createDocumentTextSnapshot(snapshot)
  const sorted = edits.map(({ range, newText, annotationId }) => ({
    from: offset(text, range.start),
    to: offset(text, range.end),
    text: normalizeLineEndings(newText),
    annotationId,
  }))
  sorted.sort((a, b) => a.from - b.from || a.to - b.to)
  let previous: TextEdit | undefined
  for (const edit of sorted) {
    if (edit.from > edit.to) throw new Error('The edit range is reversed.')
    if (previous && edit.from < previous.to) throw new Error('The edit ranges overlap.')
    if (previous?.from === edit.from && edit.from === edit.to)
      throw new Error('Multiple insertions at the same position are ambiguous.')
    previous = edit
  }
  const effective = sorted.filter(({ from, to, text }) => from !== to || text.length > 0)
  const snapped = snapBatchEditRanges(snapshot, effective)
  checkAnnotations(effective, snapped)
  return snapped
}

function selectionRanges(snapshot: PieceTableSnapshot, view: TextFile['sourceView']) {
  if (!view) return
  const { selections } = normalizeSelectionSet(snapshot, view.getSelections())
  return selections.map((selection) => {
    const resolved = resolveSelection(snapshot, selection)
    return { resolved, start: resolved.startOffset, end: resolved.endOffset }
  })
}

// Selections are in document order. Walk each batch once, preserving a caret's
// position within a renamed identifier and moving its old end to the new end.
function projectOffsets(edits: Batch) {
  let first = 0
  let delta = 0
  return (offset: number) => {
    let inserted = 0
    for (let index = first; index < edits.length; index++) {
      const { from, to, text } = edits[index]!
      if (offset < from) break
      inserted += text.length
      if (edits[index + 1]?.from === from) continue
      if (offset === to) return delta + from + inserted
      if (offset < to) return delta + Math.min(offset, from + inserted)
      delta += inserted - (to - from)
      inserted = 0
      first = index + 1
    }
    return offset + delta
  }
}

// Compose each step onto the original coordinates. Keeping just two batches
// in the bounded edit chain preserves gaps and their anchors in other views
// even for a long sequence of dependent operations.
function compose(previous: Batch, next: Batch): Batch {
  const chain = new DocumentEditChain()
  const start = chain.point
  for (const edits of [previous, next]) {
    const revisionBefore = chain.point.revision
    chain.record({
      edits,
      revisionBefore,
      revisionAfter: revisionBefore + 1,
      textChanged: true,
      logicalRevisionCount: 1,
      logicalRevisionScope: null,
    })
  }
  const composed = chain.changesSince(start, null)?.edits
  if (!composed) throw new Error('Could not combine the text edits.')
  return composed
}

export function textChanges(
  { expectedSnapshot, sourceView, operations, path }: TextFile,
  initialVersion: number | undefined,
) {
  if (!operations.length) return { edits: [], logicalRevisionCount: 0 }
  let snapshot = expectedSnapshot
  const ranges = selectionRanges(snapshot, sourceView)
  let edits: Batch = []
  let logicalRevisionCount = 0
  for (const operation of operations) {
    const version = initialVersion === undefined ? undefined : initialVersion + logicalRevisionCount
    if (operation.version !== null && operation.version !== version)
      throw new Error(`The version of ${path} does not match the requested edit.`)
    const step = batch(snapshot, operation.edits)
    const next = applyBatchToPieceTable(retainPieceTableSnapshot(snapshot), step)
    if (pieceTableSnapshotsHaveSameText(snapshot, next)) continue
    if (version !== undefined && !Number.isSafeInteger(version + 1))
      throw new Error(`The version of ${path} cannot advance.`)
    snapshot = next
    edits = logicalRevisionCount ? compose(edits, step) : step
    logicalRevisionCount++
    if (!ranges) continue
    const project = projectOffsets(step)
    for (const range of ranges) {
      range.start = project(range.start)
      range.end = project(range.end)
    }
  }
  if (logicalRevisionCount > 1 && pieceTableSnapshotsHaveSameText(expectedSnapshot, snapshot))
    edits = []
  const selections = edits.length
    ? ranges?.map(({ resolved, start, end }) => selectionRangeWithAffinity(resolved, start, end))
    : undefined
  return { edits, selections, logicalRevisionCount }
}
