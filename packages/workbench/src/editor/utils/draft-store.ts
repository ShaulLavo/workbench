import {
  createAnchorSelection,
  createEditorTextBuffer,
  createSelectionSet,
  normalizeLineEndings,
  type DocumentTextSnapshot,
  type EditorBufferSession,
  type EditorTextBuffer,
  type EditorTextBufferChange,
  type TextEdit,
} from '@singapore-editor/core'
import { subscribeDocumentTransactions } from '@singapore-editor/core/internals'
import {
  displacedDocumentId,
  isDetachedDocumentId,
  type DocumentConflict,
  type DocumentId,
  type EditorDocumentAdapter,
  type LoadedDocument,
  type RecoveredDocumentDraft,
  type WriteOutcome,
} from '../../core/index'

type RefusedWrite = Extract<WriteOutcome, { readonly written: false }>
type ConflictChoice = 'keep-mine' | 'take-theirs'
const saveOperation = 'save'
type DraftOperation = typeof saveOperation | ConflictChoice

const skippedResult = Object.freeze({ status: 'skipped' as const })

export type DraftOperationResult =
  | { readonly status: 'saved'; readonly durable?: false; readonly documentId?: DocumentId }
  | typeof skippedResult
  | { readonly status: 'reloaded' | 'failed' }
  | {
      readonly status: 'conflict'
      readonly outcome: RefusedWrite
      readonly documentId?: DocumentId
    }

export interface DraftOperationError {
  readonly operation: DraftOperation
  readonly message: string
}

export interface DirtyDocumentSnapshot {
  readonly documentId: DocumentId
  readonly text: string
  readonly baseRevision: string | undefined
  readonly baseText: string | undefined
  readonly bufferRevision: number
  readonly missing: boolean
  readonly unconfirmed: boolean
  /** Restore this warning through recoveredDraft even when live storage has matching text. */
  readonly durabilityError?: string
  readonly conflictWithDisk: boolean
}

export type ReconciledMoveState =
  | { readonly kind: 'unchanged'; readonly revision: string }
  | { readonly kind: 'conflict'; readonly diskText: string; readonly diskRevision: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error'; readonly message: string }

export interface CommitRenameResult {
  readonly renamed: readonly { readonly from: DocumentId; readonly to: DocumentId }[]
  readonly displaced: readonly { readonly from: DocumentId; readonly to: DocumentId }[]
}

export const DraftChangeKind = {
  Edit: 'edit',
  State: 'state',
  Reload: 'reload',
  Recover: 'recover',
} as const

export type DraftStoreChangeEvent = {
  readonly kind: (typeof DraftChangeKind)[keyof typeof DraftChangeKind]
  readonly documentId: DocumentId
}

export type SyncDiskResult =
  | 'unchanged'
  | 'reloaded'
  | 'marked-clean'
  | 'missing'
  | 'conflict'
  | 'skipped'

export interface DocumentMoveLockHandle {
  commitRename(
    from: string,
    to: string,
    reconciledStates?: ReadonlyMap<DocumentId, ReconciledMoveState>,
  ): CommitRenameResult
  release(): void
}

export interface DocumentDraftEntry {
  documentId: DocumentId
  readonly buffer: EditorTextBuffer
  revision: string | undefined
  diskBaselineText: string | undefined
  languageId?: string
  byteLength: number
  readOnly?: boolean
  hasBuffer: boolean
  missing: boolean
  needsReconciliation: boolean
  unconfirmed: boolean
  durabilityWarning: DraftOperationError | undefined
  conflict: DocumentConflict | undefined
  error: DraftOperationError | undefined
  resolvingConflict: boolean
  replacingFromDisk: boolean
  discarded: boolean
  inFlightSaveRevision: number | undefined
  pendingOperations: number
  queue: Promise<void>
  stopWatching?: () => void
  dispose: () => void
}

interface PendingDraftLoad {
  readonly promise: Promise<DocumentDraftEntry | undefined>
  stopWatching?: () => void
}

interface ActivePathLock {
  readonly roots: readonly string[]
  readonly done: Promise<void>
  readonly resolve: () => void
}

interface InFlightPathOp {
  readonly getPath: () => string
  readonly done: Promise<void>
}

interface AdapterDraftStore {
  readonly entries: Map<DocumentId, DocumentDraftEntry>
  readonly detached: Map<DocumentId, DocumentDraftEntry>
  readonly openTabs: Map<DocumentId, number>
  readonly listenersByDoc: Map<DocumentId, Set<() => void>>
  readonly storeListeners: Set<(event: DraftStoreChangeEvent) => void>
  readonly loads: Map<DocumentId, PendingDraftLoad>
  readonly activeLocks: Set<ActivePathLock>
  readonly inFlightOps: Set<InFlightPathOp>
  displacedSeq: number
}

interface ExpandedEditWindow {
  bStart: number
  bEnd: number
  aStart: number
  aEnd: number
}

const adapterDraftStores = new WeakMap<EditorDocumentAdapter, AdapterDraftStore>()

function getAdapterStore(adapter: EditorDocumentAdapter): AdapterDraftStore {
  let store = adapterDraftStores.get(adapter)
  if (!store) {
    store = {
      entries: new Map<DocumentId, DocumentDraftEntry>(),
      detached: new Map(),
      openTabs: new Map(),
      listenersByDoc: new Map<DocumentId, Set<() => void>>(),
      storeListeners: new Set(),
      loads: new Map(),
      activeLocks: new Set(),
      inFlightOps: new Set(),
      displacedSeq: 0,
    }
    adapterDraftStores.set(adapter, store)
  }
  return store
}

function emitStoreEvent(store: AdapterDraftStore, event: DraftStoreChangeEvent): void {
  for (const listener of Array.from(store.storeListeners)) {
    if (store.storeListeners.has(listener)) listener(event)
  }
}

function notifyListenerSet(listeners: ReadonlySet<() => void>): void {
  for (const listener of Array.from(listeners)) {
    if (listeners.has(listener)) listener()
  }
}

function notifyDraftListeners(store: AdapterDraftStore, documentId: DocumentId): void {
  const listeners = store.listenersByDoc.get(documentId)
  if (listeners) notifyListenerSet(listeners)
}

function notifyDoc(store: AdapterDraftStore, documentId: DocumentId): void {
  notifyDraftListeners(store, documentId)
  emitStoreEvent(store, { kind: DraftChangeKind.State, documentId })
}

function normalizeLockPath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '')
}

function pathsOverlap(a: string, b: string): boolean {
  const left = normalizeLockPath(a)
  const right = normalizeLockPath(b)
  if (left === right || left === '' || right === '') return true
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

function anyRootOverlaps(roots: readonly string[], target: string): boolean {
  for (const root of roots) {
    if (pathsOverlap(root, target)) return true
  }
  return false
}

function lockRootsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const root of left) {
    if (anyRootOverlaps(right, root)) return true
  }
  return false
}

function isSameOrInsidePath(path: string, root: string): boolean {
  if (path === root) return true
  if (root === '') return !isDetachedDocumentId(path)
  return path.startsWith(`${root}/`)
}

function remapMovedPath(path: string, from: string, to: string): string {
  if (path === from) return to
  return `${to}${path.slice(from.length)}`
}

function collectBlockingLocksForTarget(store: AdapterDraftStore, target: string): Promise<void>[] {
  const blocking: Promise<void>[] = []
  for (const lock of store.activeLocks) {
    if (anyRootOverlaps(lock.roots, target)) blocking.push(lock.done)
  }
  return blocking
}

async function runTrackedOp<T>(
  store: AdapterDraftStore,
  getPath: () => string,
  run: () => Promise<T>,
): Promise<T> {
  while (true) {
    const blocking = collectBlockingLocksForTarget(store, getPath())
    if (blocking.length === 0) break
    await Promise.all(blocking)
  }
  // Register in the exact same turn as the clear overlap check so no queued rename lock can slip in.
  const { promise: done, resolve } = Promise.withResolvers<void>()
  const op: InFlightPathOp = { getPath, done }
  store.inFlightOps.add(op)
  try {
    return await run()
  } finally {
    store.inFlightOps.delete(op)
    resolve()
  }
}

export function isDocumentOnDisk(
  doc: LoadedDocument | undefined,
): doc is LoadedDocument & { revision: string } {
  return doc?.revision !== undefined && !doc.missing
}

export function isDraftEntryDirty(entry: DocumentDraftEntry): boolean {
  if (entry.buffer.isDirty() || entry.unconfirmed) return true
  return (
    entry.inFlightSaveRevision !== undefined &&
    entry.inFlightSaveRevision !== entry.buffer.getRevision()
  )
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Computes exact UTF-8 byte length matching TextEncoder (including 3-byte U+FFFD for unpaired surrogates). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
      continue
    }
    if (code <= 0x7ff) {
      bytes += 2
      continue
    }
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
      bytes += 4
      i += 1
      continue
    }
    bytes += 3
  }
  return bytes
}

/** Computes exact UTF-8 byte length of a normalized Singapore `DocumentTextSnapshot` without materializing. */
function utf8ByteLengthOfSnapshot(snapshot: DocumentTextSnapshot): number {
  let bytes = 0
  let pendingHigh = false
  snapshot.forEachTextChunk((chunk) => {
    for (let i = 0; i < chunk.length; i += 1) {
      const code = chunk.charCodeAt(i)
      if (pendingHigh && isLowSurrogate(code)) {
        pendingHigh = false
        bytes += 4
        continue
      }
      if (pendingHigh) {
        pendingHigh = false
        bytes += 3
      }
      if (code <= 0x7f) {
        bytes += 1
        continue
      }
      if (code <= 0x7ff) {
        bytes += 2
        continue
      }
      if (isHighSurrogate(code)) {
        pendingHigh = true
        continue
      }
      bytes += 3
    }
  })
  if (pendingHigh) bytes += 3
  return bytes
}

/**
 * Computes exact incremental UTF-8 byte-length delta across a batch of edits without reading the
 * full document.
 */
export function computeIncrementalUtf8Delta(
  before: DocumentTextSnapshot,
  after: DocumentTextSnapshot,
  edits: readonly TextEdit[],
): number {
  if (edits.length === 0) return 0
  const sorted = edits.toSorted((a, b) => a.from - b.from || a.to - b.to)
  const windows: ExpandedEditWindow[] = []
  let cumDelta = 0

  for (const edit of sorted) {
    const bStart = edit.from
    const bEnd = edit.to
    const aStart = edit.from + cumDelta
    const aEnd = aStart + edit.text.length
    cumDelta += edit.text.length - (edit.to - edit.from)

    const prev = windows.at(-1)
    if (prev && bStart <= prev.bEnd) {
      prev.bEnd = Math.max(prev.bEnd, bEnd)
      prev.aEnd = Math.max(prev.aEnd, aEnd)
    } else {
      windows.push({ bStart, bEnd, aStart, aEnd })
    }
  }

  let byteDelta = 0
  for (const window of windows) {
    if (
      window.bStart > 0 &&
      window.aStart > 0 &&
      isHighSurrogate(before.readRange(window.bStart - 1, window.bStart).charCodeAt(0))
    ) {
      window.bStart -= 1
      window.aStart -= 1
    }
    if (
      window.bEnd < before.length &&
      window.aEnd < after.length &&
      isLowSurrogate(before.readRange(window.bEnd, window.bEnd + 1).charCodeAt(0))
    ) {
      window.bEnd += 1
      window.aEnd += 1
    }
    const beforeSlice = before.readRange(window.bStart, window.bEnd)
    const afterSlice = after.readRange(window.aStart, window.aEnd)
    byteDelta += utf8ByteLength(afterSlice) - utf8ByteLength(beforeSlice)
  }
  return byteDelta
}

export function getDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
): DocumentDraftEntry | undefined {
  return adapterDraftStores.get(adapter)?.entries.get(documentId)
}

/** Lists every currently loaded or detached open document draft ID for `adapter`. */
export function getOpenDocumentDraftIds(adapter: EditorDocumentAdapter): readonly DocumentId[] {
  const store = adapterDraftStores.get(adapter)
  if (!store) return []
  const ids = new Set<DocumentId>(store.entries.keys())
  for (const id of store.detached.keys()) ids.add(id)
  return Array.from(ids)
}

/** Subscribes to store-wide draft edits and state transitions for an adapter. */
export function subscribeDraftStore(
  adapter: EditorDocumentAdapter,
  listener: (event: DraftStoreChangeEvent) => void,
): () => void {
  const store = getAdapterStore(adapter)
  store.storeListeners.add(listener)
  return () => {
    store.storeListeners.delete(listener)
  }
}

/**
 * Explicitly discards and disposes a document draft (including dirty/unconfirmed edits), e.g.
 * after the user confirms "Don't save" when closing a tab.
 */
export function discardDocumentDraft(adapter: EditorDocumentAdapter, documentId: DocumentId): void {
  const store = adapterDraftStores.get(adapter)
  if (!store) return
  const pending = store.loads.get(documentId)
  if (pending) {
    store.loads.delete(documentId)
    pending.stopWatching?.()
  }
  const entry = store.entries.get(documentId)
  if (entry) {
    entry.discarded = true
    store.entries.delete(documentId)
    entry.stopWatching?.()
    entry.stopWatching = undefined
    entry.dispose()
  }
  const detached = store.detached.get(documentId)
  if (detached) {
    detached.discarded = true
    store.detached.delete(documentId)
    detached.dispose()
  }
  notifyDoc(store, documentId)
}

function promoteDetachedMissingDraft(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  detached: DocumentDraftEntry,
): SyncDiskResult {
  store.detached.delete(documentId)
  detached.documentId = documentId
  detached.missing = true
  detached.revision = undefined
  detached.diskBaselineText = undefined
  detached.conflict = undefined
  store.entries.set(documentId, detached)
  bindEntryConflictWatcher(store, adapter, detached)
  notifyDoc(store, documentId)
  return 'missing'
}

function matchesDiskText(snapshot: DocumentTextSnapshot, raw: string): boolean {
  // Each line break can account for at most one extra CR on disk.
  const extra = raw.length - snapshot.length
  if (extra < 0 || extra >= snapshot.lineCount) return false
  const text = normalizeLineEndings(raw)
  if (text.length !== snapshot.length) return false
  let matches = true
  snapshot.forEachTextChunk((chunk, start) => {
    matches &&= text.startsWith(chunk, start)
  })
  return matches
}

/**
 * Reconciles an open draft with the latest disk state observed outside the editor (for example,
 * a shell write or deletion). Clean drafts reload silently. Matching text marks a dirty draft
 * clean unless a live write still needs a durable save. In that case the retry revision advances
 * and the draft stays dirty. Removed files retain their buffer for explicit recreation.
 */
export function syncDocumentDraftFromDisk(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  disk: LoadedDocument | undefined,
): SyncDiskResult {
  const store = adapterDraftStores.get(adapter)
  if (!store) return 'skipped'
  const isMissing = !isDocumentOnDisk(disk)
  const entry = store.entries.get(documentId)
  if (!entry) {
    const detached = store.detached.get(documentId)
    if (!detached || !isMissing) return 'skipped'
    detached.readOnly = disk?.readOnly ?? detached.readOnly
    return promoteDetachedMissingDraft(store, adapter, documentId, detached)
  }
  if (entry.pendingOperations > 0 || entry.resolvingConflict) return 'skipped'

  if (
    isMissing &&
    entry.missing &&
    (disk?.readOnly === undefined || disk.readOnly === entry.readOnly) &&
    !entry.needsReconciliation &&
    entry.conflict === undefined &&
    entry.revision === undefined
  ) {
    return 'unchanged'
  }
  if (entry.needsReconciliation) {
    entry.needsReconciliation = false
    entry.error = entry.durabilityWarning
  }

  if (isMissing) {
    entry.readOnly = disk?.readOnly ?? entry.readOnly
    entry.missing = true
    entry.revision = undefined
    entry.diskBaselineText = undefined
    entry.conflict = undefined
    notifyDoc(store, entry.documentId)
    return 'missing'
  }

  if (disk.revision === entry.revision) {
    const metadataChanged = entry.languageId !== disk.languageId || entry.readOnly !== disk.readOnly
    if (!entry.missing && entry.conflict === undefined && !metadataChanged) return 'unchanged'
    entry.languageId = disk.languageId
    entry.readOnly = disk.readOnly
    entry.missing = false
    entry.conflict = undefined
    notifyDoc(store, entry.documentId)
    return 'unchanged'
  }

  const dirty = isDraftEntryDirty(entry)
  const matchesVolatileBase =
    entry.durabilityWarning !== undefined && entry.diskBaselineText === disk.text
  const matchesDisk =
    matchesVolatileBase ||
    (entry.hasBuffer && matchesDiskText(entry.buffer.getTextSnapshot(), disk.text))
  if (!dirty && !matchesDisk) {
    replaceBufferFromDisk(entry, disk)
    entry.conflict = undefined
    notifyDoc(store, entry.documentId)
    return 'reloaded'
  }

  if (matchesDisk) {
    entry.revision = disk.revision
    entry.diskBaselineText = disk.text
    entry.languageId = disk.languageId
    entry.readOnly = disk.readOnly
    entry.missing = false
    entry.conflict = undefined
    const warning = entry.durabilityWarning
    entry.error = warning
    if (dirty && !warning) {
      entry.buffer.breakTypingRun()
      entry.unconfirmed = false
      entry.buffer.markClean()
    }
    notifyDoc(store, entry.documentId)
    return warning || !dirty ? 'unchanged' : 'marked-clean'
  }

  entry.languageId = disk.languageId
  entry.readOnly = disk.readOnly
  entry.missing = false
  entry.conflict = {
    documentId: entry.documentId,
    diskText: disk.text,
    diskRevision: disk.revision,
  }
  notifyDoc(store, entry.documentId)
  return 'conflict'
}

/** Snapshots every dirty or unconfirmed draft for recovery persistence (pagehide, beforeunload, takeover). */
export function getDirtyDocumentSnapshots(
  adapter: EditorDocumentAdapter,
): readonly DirtyDocumentSnapshot[] {
  const store = adapterDraftStores.get(adapter)
  if (!store) return []
  const snapshots: DirtyDocumentSnapshot[] = []
  for (const entry of store.entries.values()) {
    if (!entry.hasBuffer || !isDraftEntryDirty(entry)) continue
    snapshots.push({
      documentId: entry.documentId,
      text: entry.buffer.materializeFullText(),
      baseRevision: entry.revision,
      baseText: entry.diskBaselineText,
      bufferRevision: entry.buffer.getRevision(),
      missing: entry.missing,
      unconfirmed: entry.unconfirmed,
      durabilityError: entry.durabilityWarning?.message,
      conflictWithDisk: entry.conflict !== undefined,
    })
  }
  return snapshots
}

function pruneClosedDraft(store: AdapterDraftStore, documentId: DocumentId): void {
  if (store.listenersByDoc.has(documentId)) return
  const pending = store.loads.get(documentId)
  store.loads.delete(documentId)
  pending?.stopWatching?.()

  const entry = store.entries.get(documentId)
  const isOpen = store.openTabs.has(documentId)
  const keepLive =
    entry !== undefined &&
    (entry.pendingOperations > 0 || isDraftEntryDirty(entry) || (isOpen && entry.missing))
  if (entry && !keepLive) {
    store.entries.delete(documentId)
    entry.stopWatching?.()
    entry.stopWatching = undefined
    if (isOpen) store.detached.set(documentId, entry)
    else entry.dispose()
  }
  if (isOpen) return
  store.detached.get(documentId)?.dispose()
  store.detached.delete(documentId)
}

export function trackOpenDocumentDrafts(adapter: EditorDocumentAdapter) {
  const store = getAdapterStore(adapter)
  let openIds: ReadonlySet<DocumentId> = new Set()
  return (nextIds: ReadonlySet<DocumentId>) => {
    for (const id of nextIds) {
      if (openIds.has(id)) continue
      store.openTabs.set(id, (store.openTabs.get(id) ?? 0) + 1)
    }
    for (const id of openIds) {
      if (nextIds.has(id)) continue
      const remaining = (store.openTabs.get(id) ?? 1) - 1
      if (remaining > 0) {
        store.openTabs.set(id, remaining)
        continue
      }
      store.openTabs.delete(id)
      queueMicrotask(() => pruneClosedDraft(store, id))
    }
    openIds = nextIds
  }
}

export function subscribeDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  listener: () => void,
): () => void {
  const store = getAdapterStore(adapter)
  let listeners = store.listenersByDoc.get(documentId)
  if (!listeners) {
    listeners = new Set()
    store.listenersByDoc.set(documentId, listeners)
  }
  listeners.add(listener)
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return
    store.listenersByDoc.delete(documentId)
    // A pane remount in the same commit keeps its live buffer, including in StrictMode.
    queueMicrotask(() => pruneClosedDraft(store, documentId))
  }
}

function subscribeBuffer(store: AdapterDraftStore, entry: DocumentDraftEntry): () => void {
  return entry.buffer.subscribe((event: EditorTextBufferChange) => {
    if (entry.replacingFromDisk || entry.discarded) return
    if (event.change.kind === 'save-checkpoint') {
      notifyDoc(store, entry.documentId)
      return
    }
    if (event.change.edits.length === 0) return
    entry.byteLength += computeIncrementalUtf8Delta(
      event.textSnapshotBefore,
      event.change.textSnapshot,
      event.change.edits,
    )
    emitStoreEvent(store, { kind: DraftChangeKind.Edit, documentId: entry.documentId })
    notifyDoc(store, entry.documentId)
  })
}

function watchDocumentConflicts(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  onConflict: (conflict: DocumentConflict) => void,
): () => void {
  const source = adapter.getConflict(documentId)
  let observed = source.getSnapshot()
  const sync = () => {
    const next = source.getSnapshot()
    if (next === observed) return
    observed = next
    if (next) onConflict(next)
  }
  const stop = source.subscribe(sync)
  sync()
  return stop
}

function updateDraftConflict(entry: DocumentDraftEntry, conflict: DocumentConflict): boolean {
  if (conflict.diskRevision === entry.revision) return false
  if (entry.conflict && entry.conflict.diskRevision === conflict.diskRevision) return false
  entry.conflict = { ...conflict, documentId: entry.documentId }
  return true
}

function bindEntryConflictWatcher(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
): void {
  entry.stopWatching?.()
  if (entry.discarded) return
  entry.stopWatching = watchDocumentConflicts(adapter, entry.documentId, (conflict) => {
    if (entry.discarded) return
    if (updateDraftConflict(entry, conflict)) notifyDoc(store, entry.documentId)
  })
}

function resolveInitialDraftBase(
  doc: LoadedDocument | undefined,
  recovered: RecoveredDocumentDraft | undefined,
  isMissingOnDisk: boolean,
  hasConflict: boolean,
): { readonly revision: string | undefined; readonly baseText: string | undefined } {
  if (isMissingOnDisk) return { revision: undefined, baseText: undefined }
  if (hasConflict) return { revision: recovered?.baseRevision, baseText: recovered?.baseText }
  return { revision: doc?.revision, baseText: doc?.text }
}

function createDocumentDraft(
  store: AdapterDraftStore,
  documentId: DocumentId,
  doc: LoadedDocument | undefined,
): DocumentDraftEntry {
  const recovered = doc?.recoveredDraft
  const durabilityWarning: DraftOperationError | undefined =
    recovered?.durabilityError === undefined
      ? undefined
      : { operation: saveOperation, message: recovered.durabilityError }
  const isMissingOnDisk = !isDocumentOnDisk(doc)
  const hasBuffer = Boolean(recovered) || !isMissingOnDisk
  const initialText = recovered ? recovered.text : (doc?.text ?? '')
  const buffer = createEditorTextBuffer(initialText)
  const hasConflict = !isMissingOnDisk && Boolean(recovered?.conflictWithDisk) && Boolean(doc)

  let initialConflict: DocumentConflict | undefined
  if (hasConflict && doc) {
    initialConflict = {
      documentId,
      diskText: doc.text,
      diskRevision: doc.revision,
    }
  }
  const initialBase = resolveInitialDraftBase(doc, recovered, isMissingOnDisk, hasConflict)

  const entry: DocumentDraftEntry = {
    documentId,
    buffer,
    revision: initialBase.revision,
    diskBaselineText: initialBase.baseText,
    languageId: doc?.languageId,
    byteLength: utf8ByteLengthOfSnapshot(buffer.getTextSnapshot()),
    readOnly: doc?.readOnly,
    hasBuffer,
    missing: isMissingOnDisk,
    needsReconciliation: false,
    unconfirmed: Boolean(recovered),
    durabilityWarning,
    conflict: initialConflict,
    error: durabilityWarning,
    resolvingConflict: false,
    replacingFromDisk: false,
    discarded: false,
    inFlightSaveRevision: undefined,
    pendingOperations: 0,
    queue: Promise.resolve(),
    dispose: () => unsubscribeBuffer(),
  }
  const unsubscribeBuffer = subscribeBuffer(store, entry)
  return entry
}

function registerDraft(store: AdapterDraftStore, entry: DocumentDraftEntry) {
  store.entries.set(entry.documentId, entry)
  // As for edits, let the host subscribe before publishing the first dirty state.
  if (entry.unconfirmed) {
    emitStoreEvent(store, { kind: DraftChangeKind.Recover, documentId: entry.documentId })
    notifyDraftListeners(store, entry.documentId)
  } else notifyDoc(store, entry.documentId)
  return entry
}

export function seedDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  doc: LoadedDocument,
): DocumentDraftEntry {
  const store = getAdapterStore(adapter)
  const existing = store.entries.get(documentId)
  if (existing) return existing
  const entry = createDocumentDraft(store, documentId, doc)
  bindEntryConflictWatcher(store, adapter, entry)
  return registerDraft(store, entry)
}

function reuseDetachedDraft(
  store: AdapterDraftStore,
  documentId: DocumentId,
  doc: LoadedDocument | undefined,
): DocumentDraftEntry {
  const detached = store.detached.get(documentId)
  store.detached.delete(documentId)
  const isMissing = !isDocumentOnDisk(doc)
  if (detached && !doc?.recoveredDraft && isMissing && detached.hasBuffer) {
    detached.documentId = documentId
    detached.readOnly = doc?.readOnly ?? detached.readOnly
    detached.conflict = undefined
    detached.revision = undefined
    detached.diskBaselineText = undefined
    detached.missing = true
    return detached
  }
  if (detached && !doc?.recoveredDraft && !isMissing && detached.revision === doc.revision) {
    detached.documentId = documentId
    detached.conflict = undefined
    detached.languageId = doc.languageId
    detached.readOnly = doc.readOnly
    detached.missing = false
    detached.hasBuffer = true
    detached.diskBaselineText = doc.text
    return detached
  }
  const previousReadOnly = detached?.readOnly
  detached?.dispose()
  const entry = createDocumentDraft(store, documentId, doc)
  if (isMissing && doc?.recoveredDraft) entry.readOnly ??= previousReadOnly
  return entry
}

async function readDocumentDraft(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  loading: PendingDraftLoad,
): Promise<DocumentDraftEntry | undefined> {
  if (store.loads.get(documentId) !== loading) return undefined
  const entryRef: { current?: DocumentDraftEntry } = {}
  let pendingConflict: DocumentConflict | undefined
  const stopWatching = watchDocumentConflicts(adapter, documentId, (conflict) => {
    if (!entryRef.current) {
      pendingConflict = conflict
      return
    }
    if (updateDraftConflict(entryRef.current, conflict))
      notifyDoc(store, entryRef.current.documentId)
  })
  loading.stopWatching = stopWatching
  const doc = await runTrackedOp(
    store,
    () => documentId,
    () => adapter.loadDocument(documentId),
  )
  if (store.loads.get(documentId) !== loading) return undefined
  const existing = store.entries.get(documentId)
  if (existing) return existing
  const entry = reuseDetachedDraft(store, documentId, doc)
  entryRef.current = entry
  entry.stopWatching = stopWatching
  loading.stopWatching = undefined
  if (pendingConflict) updateDraftConflict(entry, pendingConflict)
  return registerDraft(store, entry)
}

export function loadDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
): Promise<DocumentDraftEntry | undefined> {
  const store = getAdapterStore(adapter)
  const entry = store.entries.get(documentId)
  if (entry) return Promise.resolve(entry)
  const pending = store.loads.get(documentId)
  if (pending) return pending.promise

  const loading: PendingDraftLoad = {
    promise: Promise.resolve()
      .then(() => readDocumentDraft(store, adapter, documentId, loading))
      .finally(() => {
        if (store.loads.get(documentId) !== loading) return
        store.loads.delete(documentId)
        loading.stopWatching?.()
      }),
  }
  store.loads.set(documentId, loading)
  return loading.promise
}

function applyDiskBufferContent(buffer: EditorTextBuffer, text: string): void {
  const snapshot = buffer.getSnapshot()
  if (snapshot.length === 0 && text.length === 0) {
    const empty = buffer.captureSaveCheckpoint()
    if (buffer.getHistoryGraph().nodes.length > 1 && buffer.clearHistory().kind === 'none') {
      throw new Error('The document is being updated. Try again.')
    }
    buffer.markClean(empty)
    return
  }

  // Establish the disk baseline before change listeners can edit the new text.
  const stop = subscribeDocumentTransactions(buffer, () => {
    stop()
    buffer.markClean()
    buffer.clearHistory()
  })
  try {
    const selection = createSelectionSet([createAnchorSelection(snapshot, 0, 0)])
    const change = buffer.applyEdits(selection, [{ from: 0, to: snapshot.length, text }], {
      history: 'skip',
      origin: 'external',
    })
    if (change.kind === 'none') throw new Error('The document is being updated. Try again.')
  } finally {
    stop()
  }
}

function replaceBufferFromDisk(entry: DocumentDraftEntry, doc: LoadedDocument | undefined): void {
  entry.replacingFromDisk = true
  try {
    const isMissing = !isDocumentOnDisk(doc)
    applyDiskBufferContent(entry.buffer, isMissing ? '' : doc.text)
    entry.revision = isMissing ? undefined : doc.revision
    entry.diskBaselineText = isMissing ? undefined : doc.text
    entry.languageId = doc?.languageId
    entry.byteLength = utf8ByteLengthOfSnapshot(entry.buffer.getTextSnapshot())
    entry.readOnly = doc?.readOnly
    entry.missing = isMissing
    entry.needsReconciliation = false
    entry.hasBuffer = !isMissing || entry.buffer.isDirty()
    entry.unconfirmed = false
    entry.durabilityWarning = undefined
    entry.error = undefined
  } finally {
    entry.replacingFromDisk = false
  }
}

function enqueueOperation(
  store: AdapterDraftStore,
  entry: DocumentDraftEntry,
  operation: DraftOperation,
  run: () => Promise<DraftOperationResult>,
): Promise<DraftOperationResult> {
  entry.pendingOperations += 1
  const result = entry.queue.then(async (): Promise<DraftOperationResult> => {
    if (entry.discarded) return skippedResult
    const previousError = entry.error
    if (!entry.needsReconciliation) entry.error = entry.durabilityWarning
    try {
      const outcome = await run()
      if (entry.discarded) return skippedResult
      if (
        outcome.status === skippedResult.status &&
        entry.error === entry.durabilityWarning &&
        previousError !== undefined
      ) {
        entry.error = previousError
      }
      return outcome
    } catch (cause) {
      if (entry.discarded) return skippedResult
      entry.error = {
        operation,
        message: cause instanceof Error ? cause.message : 'Unexpected document adapter error',
      }
      return { status: 'failed' }
    } finally {
      entry.pendingOperations -= 1
      if (operation !== saveOperation) entry.resolvingConflict = false
      if (!entry.discarded) {
        notifyDoc(store, entry.documentId)
        pruneClosedDraft(store, entry.documentId)
      }
    }
  })
  entry.queue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

function recordConflict(entry: DocumentDraftEntry, outcome: RefusedWrite): DraftOperationResult {
  if (outcome.currentRevision !== undefined) {
    entry.missing = false
    entry.needsReconciliation = false
  }
  if (!entry.conflict || entry.conflict.diskRevision !== outcome.currentRevision) {
    entry.conflict = {
      documentId: entry.documentId,
      diskText: outcome.currentText,
      diskRevision: outcome.currentRevision,
    }
  }
  return { status: 'conflict', outcome }
}

function evictOrDisplaceOccupant(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  occupant: DocumentDraftEntry,
  targetId: DocumentId,
): DocumentId | undefined {
  store.entries.delete(targetId)
  if (isDraftEntryDirty(occupant) && occupant.hasBuffer) {
    let detachedId: DocumentId
    do {
      store.displacedSeq += 1
      detachedId = displacedDocumentId(store.displacedSeq, targetId)
    } while (
      store.entries.has(detachedId) ||
      store.detached.has(detachedId) ||
      store.loads.has(detachedId)
    )
    occupant.documentId = detachedId
    occupant.missing = true
    occupant.needsReconciliation = false
    occupant.revision = undefined
    occupant.conflict = undefined
    occupant.unconfirmed = true
    store.entries.set(detachedId, occupant)
    bindEntryConflictWatcher(store, adapter, occupant)
    return detachedId
  }
  occupant.stopWatching?.()
  occupant.dispose()
  return undefined
}

function promoteEntryDocumentId(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
  nextDocumentId: DocumentId,
): void {
  const prevId = entry.documentId
  if (prevId === nextDocumentId) return
  if (store.entries.get(prevId) === entry) {
    store.entries.delete(prevId)
  }
  const occupant = store.entries.get(nextDocumentId)
  const displacedId =
    occupant && occupant !== entry
      ? evictOrDisplaceOccupant(store, adapter, occupant, nextDocumentId)
      : undefined
  entry.documentId = nextDocumentId
  store.entries.set(nextDocumentId, entry)
  bindEntryConflictWatcher(store, adapter, entry)
  notifyDoc(store, prevId)
  if (displacedId) notifyDoc(store, displacedId)
  notifyDoc(store, nextDocumentId)
  if (displacedId) adapter.onDocumentPromoted?.(nextDocumentId, displacedId)
  adapter.onDocumentPromoted?.(prevId, nextDocumentId)
}

function applyFailedSaveOutcome(
  entry: DocumentDraftEntry,
  outcome: Extract<WriteOutcome, { readonly written: false }>,
  previousConflict: DocumentConflict | undefined,
): DraftOperationResult {
  if (entry.conflict && entry.conflict !== previousConflict) {
    if (outcome.currentRevision !== undefined) {
      entry.missing = false
      entry.needsReconciliation = false
    }
    return { status: 'conflict', outcome }
  }
  return recordConflict(entry, outcome)
}

function applySaveOutcome(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
  outcome: WriteOutcome,
  savedBufferRevision: number,
  checkpoint: ReturnType<EditorTextBuffer['captureSaveCheckpoint']>,
  text: string,
  expectedRevision: string | undefined,
  previousConflict: DocumentConflict | undefined,
): DraftOperationResult {
  if (entry.discarded) return skippedResult
  if (!outcome.written) return applyFailedSaveOutcome(entry, outcome, previousConflict)

  const nextDocumentId =
    outcome.savedDocumentId && outcome.savedDocumentId !== entry.documentId
      ? outcome.savedDocumentId
      : undefined
  entry.revision = outcome.nextRevision
  entry.missing = false
  entry.needsReconciliation = false
  entry.diskBaselineText = text
  const shouldClearConflict =
    entry.conflict === previousConflict ||
    entry.conflict?.diskRevision === expectedRevision ||
    entry.conflict?.diskRevision === outcome.nextRevision
  if (shouldClearConflict) {
    entry.conflict = undefined
  }

  if (outcome.durable === false) {
    entry.unconfirmed = true
    entry.inFlightSaveRevision = undefined
    entry.durabilityWarning = {
      operation: saveOperation,
      message: outcome.durabilityError ?? 'Save could not be persisted durably',
    }
    entry.error = entry.durabilityWarning
    if (nextDocumentId) promoteEntryDocumentId(store, adapter, entry, nextDocumentId)
    return nextDocumentId
      ? { status: 'saved', durable: false, documentId: entry.documentId }
      : { status: 'saved', durable: false }
  }

  entry.unconfirmed = false
  entry.durabilityWarning = undefined
  entry.error = undefined
  entry.inFlightSaveRevision = undefined
  entry.buffer.markClean(checkpoint)
  if (entry.discarded) return skippedResult
  if (nextDocumentId) promoteEntryDocumentId(store, adapter, entry, nextDocumentId)
  if (entry.discarded) return skippedResult
  adapter.onDurableSave?.(entry.documentId, savedBufferRevision)
  return nextDocumentId ? { status: 'saved', documentId: entry.documentId } : { status: 'saved' }
}

interface SaveConditions {
  readonly requestedId: DocumentId
  readonly bufferRevision: number
  readonly skipPreparation?: boolean
  readonly session?: EditorBufferSession | null
  readonly expectedRevision: () => string | undefined
  readonly canExecute: () => boolean
}

function applySaveEdits(
  buffer: EditorTextBuffer,
  edits: readonly TextEdit[],
  session: EditorBufferSession | null | undefined,
): boolean {
  buffer.breakTypingRun()
  const before = buffer.getRevision()
  const change =
    session?.buffer === buffer
      ? session.applyEdits(edits)
      : buffer.applyEdits(
          createSelectionSet([createAnchorSelection(buffer.getSnapshot(), 0)]),
          edits,
        )
  if (change.edits.length === 0) throw new Error('Could not apply edits before saving.')
  // A synchronous subscriber may edit and undo, restoring the snapshot but advancing the revision.
  return buffer.getRevision() === before + 1 && change.snapshot === buffer.getSnapshot()
}

function persistSnapshot(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
  conditions: SaveConditions,
): Promise<DraftOperationResult> {
  return runTrackedOp(
    store,
    () => entry.documentId,
    () => writeTrackedSnapshot(store, adapter, entry, conditions),
  )
}

async function writeTrackedSnapshot(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
  conditions: SaveConditions,
): Promise<DraftOperationResult> {
  if (entry.discarded || store.entries.get(entry.documentId) !== entry || !conditions.canExecute())
    return skippedResult
  const { bufferRevision } = conditions
  const { documentId: targetId, buffer, revision, missing, diskBaselineText, conflict } = entry
  if (buffer.getRevision() !== bufferRevision) return skippedResult
  const expectedRevision = conditions.expectedRevision()
  let text = buffer.materializeFullText()
  if (adapter.prepareSave && !conditions.skipPreparation) {
    const eligible = () =>
      !entry.discarded &&
      store.entries.get(targetId) === entry &&
      entry.documentId === targetId &&
      entry.revision === revision &&
      entry.missing === missing &&
      entry.diskBaselineText === diskBaselineText &&
      entry.conflict === conflict &&
      conditions.expectedRevision() === expectedRevision &&
      conditions.canExecute()
    const current = () => eligible() && buffer.getRevision() === bufferRevision
    const edits = await adapter.prepareSave(targetId, text).catch((error: unknown) => {
      if (current()) throw error
      return undefined
    })
    // An invalidated reply must stay cancelled even if a temporary write guard reopens.
    if (!edits || !current()) return skippedResult
    if (edits.length && (!applySaveEdits(buffer, edits, conditions.session) || !eligible()))
      return skippedResult
    if (edits.length) text = buffer.materializeFullText()
  }
  buffer.breakTypingRun()
  const savedBufferRevision = buffer.getRevision()
  const checkpoint = buffer.captureSaveCheckpoint()
  entry.inFlightSaveRevision = savedBufferRevision
  try {
    const outcome = await adapter.saveDocument(targetId, text, expectedRevision)
    const result = applySaveOutcome(
      store,
      adapter,
      entry,
      outcome,
      savedBufferRevision,
      checkpoint,
      text,
      expectedRevision,
      conflict,
    )
    if (targetId === conditions.requestedId) return result
    // Report the path used under the lock, unless the adapter promoted the draft.
    if (result.status === 'conflict' || (result.status === 'saved' && result.durable !== false)) {
      return { documentId: targetId, ...result }
    }
    return result
  } finally {
    entry.inFlightSaveRevision = undefined
  }
}

export interface PersistDraftOptions {
  /** Use the initiating view's current selections for the preparation undo step. */
  readonly session?: EditorBufferSession | null
  /** Autosave skips missing, conflicted, and read-only drafts; explicit save allows recreating missing drafts. */
  readonly autosave?: boolean
  /** Explicitly persist the current text without requesting preparation edits. */
  readonly skipPreparation?: boolean
  /** Live write guard evaluated after queuing and acquiring path locks, immediately before capturing and writing. */
  readonly canWrite?: () => boolean
}

function canPersistEntry(entry: DocumentDraftEntry, autosave: boolean): boolean {
  if (
    entry.discarded ||
    entry.readOnly ||
    !entry.hasBuffer ||
    entry.conflict ||
    entry.resolvingConflict
  ) {
    return false
  }
  if (entry.needsReconciliation) return false
  if (autosave && entry.missing) return false
  return true
}

export function persistDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  options?: PersistDraftOptions,
): Promise<DraftOperationResult> {
  const store = getAdapterStore(adapter)
  const entry = store.entries.get(documentId)
  const autosave = Boolean(options?.autosave)
  const canWrite = options?.canWrite
  if (!entry) return Promise.resolve(skippedResult)
  const bufferRevision = entry.buffer.getRevision()
  const isAllowed = () => canPersistEntry(entry, autosave) && (!canWrite || canWrite())
  if (!isAllowed()) return Promise.resolve(skippedResult)
  return enqueueOperation(store, entry, saveOperation, async () => {
    if (!isAllowed()) return skippedResult
    return persistSnapshot(store, adapter, entry, {
      requestedId: documentId,
      bufferRevision,
      skipPreparation: options?.skipPreparation,
      session: options?.session,
      expectedRevision: () => (entry.missing ? undefined : entry.revision),
      canExecute: isAllowed,
    })
  })
}

async function takeDiskVersion(
  store: AdapterDraftStore,
  documentId: DocumentId,
  adapter: EditorDocumentAdapter,
  entry: DocumentDraftEntry,
  conflict: DocumentConflict,
  bufferRevision: number,
): Promise<DraftOperationResult> {
  const current = () =>
    !entry.discarded && entry.conflict === conflict && store.entries.get(documentId) === entry
  if (!current()) return skippedResult
  const disk = await adapter.loadDocument(documentId)
  if (!current()) return skippedResult
  if (disk?.revision !== conflict.diskRevision) {
    if (isDocumentOnDisk(disk)) {
      entry.languageId = disk.languageId
      entry.readOnly = disk.readOnly
    } else {
      entry.readOnly = disk?.readOnly ?? entry.readOnly
    }
    return recordConflict(entry, {
      written: false,
      currentText: disk?.text,
      currentRevision: disk?.revision,
    })
  }
  if (entry.buffer.getRevision() !== bufferRevision) {
    throw new Error('The draft changed while the disk version was loading. Try again.')
  }
  replaceBufferFromDisk(entry, disk)
  entry.conflict = undefined
  // Disk replacement suppresses the buffer edit event. Subscribers still need
  // to retire any cached copy of the discarded draft.
  emitStoreEvent(store, { kind: DraftChangeKind.Reload, documentId: entry.documentId })
  adapter.onDocumentReloaded?.(entry.documentId)
  return { status: 'reloaded' }
}

export function resolveDocumentConflict(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  conflict: DocumentConflict,
  choice: ConflictChoice,
  session?: EditorBufferSession | null,
): Promise<DraftOperationResult> {
  const store = getAdapterStore(adapter)
  const entry = store.entries.get(documentId)
  if (!entry || entry.conflict !== conflict || entry.resolvingConflict) {
    return Promise.resolve(skippedResult)
  }
  if (choice === 'keep-mine' && (entry.needsReconciliation || entry.readOnly || !entry.hasBuffer)) {
    return Promise.resolve(skippedResult)
  }

  const bufferRevision = entry.buffer.getRevision()
  entry.resolvingConflict = true
  notifyDoc(store, entry.documentId)
  return enqueueOperation(store, entry, choice, async () => {
    if (entry.conflict !== conflict) return skippedResult
    if (choice === 'keep-mine') {
      return persistSnapshot(store, adapter, entry, {
        requestedId: documentId,
        bufferRevision,
        session,
        expectedRevision: () => conflict.diskRevision,
        canExecute: () =>
          entry.conflict === conflict &&
          !entry.needsReconciliation &&
          !entry.readOnly &&
          entry.hasBuffer,
      })
    }
    return runTrackedOp(
      store,
      () => documentId,
      () => takeDiskVersion(store, documentId, adapter, entry, conflict, bufferRevision),
    )
  })
}

function applyReconciledMoveState(
  entry: DocumentDraftEntry,
  state: ReconciledMoveState | undefined,
): void {
  if (!state) return
  if (state.kind === 'unchanged') {
    entry.revision = state.revision
    entry.missing = false
    entry.needsReconciliation = false
    entry.error = entry.durabilityWarning
    if (entry.conflict?.diskRevision === state.revision) entry.conflict = undefined
    return
  }
  if (state.kind === 'conflict') {
    entry.missing = false
    entry.needsReconciliation = false
    entry.conflict = {
      documentId: entry.documentId,
      diskText: state.diskText,
      diskRevision: state.diskRevision,
    }
    return
  }
  if (state.kind === 'missing') {
    entry.missing = true
    entry.needsReconciliation = false
    entry.revision = undefined
    entry.conflict = undefined
    entry.unconfirmed = true
    return
  }
  entry.revision = undefined
  entry.needsReconciliation = true
  entry.error = { operation: saveOperation, message: state.message }
}

function displaceRenameOccupant(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  newId: DocumentId,
  movingSourceIds: ReadonlySet<DocumentId>,
  displaced: { readonly from: DocumentId; readonly to: DocumentId }[],
  touched: Set<DocumentId>,
): void {
  const occupant = store.entries.get(newId)
  if (!occupant || movingSourceIds.has(newId)) return
  const displacedId = evictOrDisplaceOccupant(store, adapter, occupant, newId)
  if (displacedId) {
    displaced.push({ from: newId, to: displacedId })
    touched.add(displacedId)
  }
  touched.add(newId)
}

function commitStoreRename(
  store: AdapterDraftStore,
  adapter: EditorDocumentAdapter,
  from: string,
  to: string,
  reconciledStates?: ReadonlyMap<DocumentId, ReconciledMoveState>,
): CommitRenameResult {
  const movedEntries: {
    readonly oldId: DocumentId
    readonly newId: DocumentId
    readonly entry: DocumentDraftEntry
  }[] = []
  const movingSourceIds = new Set<DocumentId>()
  for (const [id, entry] of store.entries) {
    if (!isSameOrInsidePath(id, from)) continue
    movingSourceIds.add(id)
    movedEntries.push({ oldId: id, newId: remapMovedPath(id, from, to), entry })
  }

  const movedDetached: {
    readonly oldId: DocumentId
    readonly newId: DocumentId
    readonly entry: DocumentDraftEntry
  }[] = []
  for (const [id, entry] of store.detached) {
    if (!isSameOrInsidePath(id, from)) continue
    movedDetached.push({ oldId: id, newId: remapMovedPath(id, from, to), entry })
  }

  const touched = new Set<DocumentId>()
  const displaced: { readonly from: DocumentId; readonly to: DocumentId }[] = []
  const renamed: { readonly from: DocumentId; readonly to: DocumentId }[] = []

  for (const item of movedEntries) {
    store.entries.delete(item.oldId)
    touched.add(item.oldId)
  }
  for (const item of movedDetached) {
    store.detached.delete(item.oldId)
  }

  // A source without a live draft still replaces the file at the destination.
  displaceRenameOccupant(store, adapter, to, movingSourceIds, displaced, touched)

  for (const item of movedEntries) {
    displaceRenameOccupant(store, adapter, item.newId, movingSourceIds, displaced, touched)
    item.entry.documentId = item.newId
    store.entries.set(item.newId, item.entry)
    bindEntryConflictWatcher(store, adapter, item.entry)
    applyReconciledMoveState(item.entry, reconciledStates?.get(item.newId))
    renamed.push({ from: item.oldId, to: item.newId })
    touched.add(item.newId)
  }

  for (const item of movedDetached) {
    const existing = store.detached.get(item.newId)
    if (existing) existing.dispose()
    item.entry.documentId = item.newId
    store.detached.set(item.newId, item.entry)
  }

  for (const id of touched) notifyDoc(store, id)
  return { renamed, displaced }
}

function collectOverlappingInFlightOps(
  store: AdapterDraftStore,
  roots: readonly string[],
): Promise<void>[] {
  const inFlight: Promise<void>[] = []
  for (const op of store.inFlightOps) {
    if (anyRootOverlaps(roots, op.getPath())) inFlight.push(op.done)
  }
  return inFlight
}

function collectBlockingLocksForRoots(
  store: AdapterDraftStore,
  roots: readonly string[],
): Promise<void>[] {
  const blockingLocks: Promise<void>[] = []
  for (const lock of store.activeLocks) {
    if (lockRootsOverlap(lock.roots, roots)) blockingLocks.push(lock.done)
  }
  return blockingLocks
}

async function drainOverlappingOps(
  store: AdapterDraftStore,
  roots: readonly string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  while (true) {
    const inFlight = collectOverlappingInFlightOps(store, roots)
    if (inFlight.length === 0) return
    await settledOrAborted(inFlight, signal)
  }
}

/** Settles when every `waits` entry settles, or rejects as soon as `signal` aborts; leaves no listener. */
function settledOrAborted(
  waits: readonly Promise<void>[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const settled = Promise.allSettled(waits).then(() => undefined)
  if (!signal) return settled
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void settled.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

export interface LockDocumentPathsOptions {
  /**
   * Abandons the acquisition. Aborting while overlapping locks are held rejects without reserving
   * anything; aborting while overlapping operations drain removes the reservation and wakes its
   * waiters. Once the handle is returned, the caller owns it and must `release()` it.
   */
  readonly signal?: AbortSignal
}

/**
 * Acquires an exclusive prefix lock over `roots`, serializing overlapping moves, saves, conflict decisions,
 * and document loads. Queued saves and Keep Mine operations follow renamed entries dynamically.
 */
export async function lockDocumentPaths(
  adapter: EditorDocumentAdapter,
  roots: readonly string[],
  options: LockDocumentPathsOptions = {},
): Promise<DocumentMoveLockHandle> {
  const { signal } = options
  signal?.throwIfAborted()
  const store = getAdapterStore(adapter)
  const normalized = roots.map(normalizeLockPath)

  while (true) {
    const blockingLocks = collectBlockingLocksForRoots(store, normalized)
    if (blockingLocks.length === 0) break
    await settledOrAborted(blockingLocks, signal)
  }
  signal?.throwIfAborted()

  const { promise: done, resolve } = Promise.withResolvers<void>()
  const myLock: ActivePathLock = { roots: normalized, done, resolve }
  store.activeLocks.add(myLock)

  try {
    await drainOverlappingOps(store, normalized, signal)
    signal?.throwIfAborted()
  } catch (error) {
    store.activeLocks.delete(myLock)
    resolve()
    throw error
  }

  let released = false
  return {
    commitRename(from, to, reconciledStates) {
      if (released) throw new Error('Cannot commit rename after lock release')
      return commitStoreRename(store, adapter, from, to, reconciledStates)
    },
    release() {
      if (released) return
      released = true
      store.activeLocks.delete(myLock)
      resolve()
    },
  }
}
