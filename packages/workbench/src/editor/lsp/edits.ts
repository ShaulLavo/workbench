import {
  DraftChangeKind,
  getDocumentDraft,
  loadDocumentDraft,
  subscribeDocumentDraft,
  subscribeDraftStore,
  type DocumentDraftEntry,
} from '../utils/draft-store'
import {
  applyTextBufferEditGroup,
  type EditorBufferSession,
  type TextBufferEditTarget,
} from '@singapore-editor/core'
import type {
  ApplyWorkspaceEditRequest,
  ApplyWorkspaceEditResult,
} from '@singapore-editor/lsp/editor'
import type { ProjectDocuments } from './project-host'
import { textChanges, TextDocument, type TextOperation } from './edits/text'

export interface EditHost {
  docs: ProjectDocuments
  /** Only canonical, editable project files may resolve. */
  path(uri: string): string | undefined
  indexed(path: string): string | undefined
  session(path: string): EditorBufferSession | undefined
  current(): boolean
  changed(paths: readonly string[]): void
}

export const Status = {
  Applied: 'applied',
  Cancelled: 'cancelled',
  Failed: 'failed',
} as const
const Code = 'workspace-edit'

function targets(
  { plan, originUri, guard, originVersion }: ApplyWorkspaceEditRequest,
  host: EditHost,
) {
  const origin = guard.documents.find((document) => document.uri === originUri)
  if (!origin || origin.version !== originVersion || !guard.isCurrent(originUri))
    throw new Error('The original document changed.')

  for (const annotation of plan.annotations.values()) {
    if (annotation.needsConfirmation) throw new Error('This change requires confirmation.')
  }

  // The triggering document also guards actions that only edit another file.
  const groups = new Map<string, TextOperation[]>([[originUri, []]])
  for (const operation of plan.operations) {
    if (operation.kind !== TextDocument) throw new Error('Only text edits are supported.')
    if (operation.edits.some(({ newText }) => newText.includes('\0') || !newText.isWellFormed()))
      throw new Error('The replacement text cannot be saved as UTF-8.')
    const entries = groups.get(operation.uri) ?? []
    entries.push(operation)
    groups.set(operation.uri, entries)
  }
  return Array.from(groups, ([uri, operations]) => {
    const path = host.path(uri)
    if (!path) throw new Error('Choose a source file in this folder.')
    const indexed = host.indexed(path)
    if (indexed === undefined) throw new Error(`Unknown file ${path}.`)
    const session = host.session(path)
    if (uri === originUri && !session) throw new Error('The original document is closed.')
    return { uri, operations, path, indexed, session }
  })
}

type Target = ReturnType<typeof targets>[number]

function writable(draft: DocumentDraftEntry | undefined): draft is DocumentDraftEntry {
  if (!draft?.hasBuffer) return false
  return (
    draft.revision !== undefined &&
    !draft.discarded &&
    !draft.readOnly &&
    !draft.missing &&
    !draft.conflict &&
    !draft.pendingOperations &&
    !draft.resolvingConflict &&
    !draft.needsReconciliation &&
    !draft.replacingFromDisk &&
    draft.inFlightSaveRevision === undefined
  )
}

function watchTargets(docs: ProjectDocuments, group: readonly Target[]) {
  const pending = new Set<string>()
  const release: (() => void)[] = []
  for (const { path } of group) {
    pending.add(path)
    release.push(subscribeDocumentDraft(docs.adapter, path, () => {}))
  }
  // Promote only actual edits and recovered text, before the host's first dirty notification.
  const stop = subscribeDraftStore(docs.adapter, ({ documentId, kind }) => {
    if (kind !== DraftChangeKind.Edit && kind !== DraftChangeKind.Recover) return
    if (pending.delete(documentId)) docs.retain(documentId)
  })
  return () => {
    for (const unsubscribe of release) unsubscribe()
    // A pending read can still register a recovered draft before the queued prunes run.
    queueMicrotask(stop)
  }
}

async function load(target: Target, host: EditHost) {
  const { path } = target
  const { docs } = host
  const retained = getDocumentDraft(docs.adapter, path)
  const draft = retained ?? (await loadDocumentDraft(docs.adapter, path))
  if (!writable(draft)) throw new Error(`Cannot edit ${path} right now.`)
  const { buffer, revision } = draft
  const expectedRevision = buffer.getRevision()
  const expectedSnapshot = buffer.getSnapshot()
  const expectedSyncPoint = buffer.getDocumentSyncPoint()
  // A retained draft can outlive a watch notification or permission change.
  if (retained) {
    const disk = await docs.workspace.read(path)
    if (!disk || disk.missing || disk.readOnly || disk.revision !== revision)
      throw new Error(`${path} changed on disk. Refresh the folder and try again.`)
  }
  return {
    ...target,
    draft,
    revision,
    buffer,
    expectedRevision,
    expectedSnapshot,
    expectedSyncPoint,
    sourceView: target.session?.view ?? null,
  }
}

type LoadedFile = Awaited<ReturnType<typeof load>>

function checkAvailable(file: LoadedFile, host: EditHost) {
  const { path, uri, indexed, session, draft, revision, buffer } = file
  if (
    host.path(uri) !== path ||
    host.indexed(path) !== indexed ||
    host.session(path)?.view !== session?.view ||
    getDocumentDraft(host.docs.adapter, path) !== draft ||
    !writable(draft) ||
    draft.revision !== revision ||
    draft.buffer !== buffer
  )
    throw new Error(`${path} is no longer available for editing.`)
}

function prepare(
  file: LoadedFile,
  { guard, logicalRevisionScope }: ApplyWorkspaceEditRequest,
): TextBufferEditTarget {
  const { path, uri, indexed, session } = file
  const { buffer, expectedRevision, expectedSnapshot, expectedSyncPoint, sourceView } = file
  const captured = guard.documents.find((document) => document.uri === uri)
  if (session && (!captured || session.buffer !== buffer))
    throw new Error(`The view of ${path} changed.`)
  if (
    captured &&
    (!guard.isCurrent(uri) ||
      captured.sourceSegment !== expectedSyncPoint.segment ||
      captured.sourceRevision !== expectedSyncPoint.revision ||
      !Number.isSafeInteger(captured.version))
  )
    throw new Error(`${path} has changed. Try again.`)
  if (!captured && buffer.materializeFullText() !== indexed)
    throw new Error(`${path} has changed since it was indexed.`)

  return {
    buffer,
    expectedRevision,
    expectedSnapshot,
    expectedSyncPoint,
    sourceView,
    logicalRevisionScope,
    ...textChanges(file, captured?.version),
  }
}

function publish(host: EditHost, paths: readonly string[]) {
  if (!paths.length) return
  try {
    host.changed(paths)
  } catch (error) {
    // The drafts have committed. A presentation error cannot cancel the edit.
    host.docs.error(error)
  }
}

export async function applyWorkspaceEdit(
  request: ApplyWorkspaceEditRequest,
  host: EditHost,
): Promise<ApplyWorkspaceEditResult> {
  const current = () =>
    !request.signal.aborted && !host.docs.switching.getSnapshot() && host.current()
  const changed: string[] = []
  let release: (() => void) | undefined
  try {
    if (!current()) return { status: Status.Cancelled }
    const group = targets(request, host)
    release = watchTargets(host.docs, group)
    const files = await Promise.all(group.map((target) => load(target, host)))
    if (!current()) return { status: Status.Cancelled }
    const edits = files.map((file) => {
      const target = prepare(file, request)
      if (target.edits.length) changed.push(file.path)
      return target
    })
    if (!current()) return { status: Status.Cancelled }
    for (const file of files) checkAvailable(file, host)
    applyTextBufferEditGroup(edits)
  } catch (error) {
    if (request.signal.aborted) return { status: Status.Cancelled }
    const message = error instanceof Error ? error.message : 'Could not apply the workspace edit.'
    return { status: Status.Failed, code: Code, message }
  } finally {
    release?.()
  }
  // A committed edit can itself abort the request and invalidate the project.
  publish(host, changed)
  return { status: Status.Applied }
}
