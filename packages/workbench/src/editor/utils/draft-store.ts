import {
  createAnchorSelection,
  createEditorTextBuffer,
  createSelectionSet,
  getDocumentMutationLeaseState,
  pieceTableSnapshotsHaveSameText,
  type DocumentTextSnapshot,
  type EditorTextBuffer,
  type EditorTextBufferChange,
  type PieceTableSnapshot,
  type TextEdit,
} from "@singapore-editor/core/document";
import type {
  DocumentConflict,
  DocumentId,
  EditorDocumentAdapter,
  LoadedDocument,
  Subscribable,
  WriteOutcome,
} from "../../core/index";

type RefusedWrite = Extract<WriteOutcome, { readonly written: false }>;
type ConflictChoice = "keep-mine" | "take-theirs";
type DraftOperation = "save" | ConflictChoice;

type DraftOperationResult =
  | { readonly status: "saved" | "reloaded" | "skipped" | "failed" }
  | { readonly status: "conflict"; readonly outcome: RefusedWrite };

interface DraftOperationError {
  readonly operation: DraftOperation;
  readonly message: string;
}

export interface DocumentDraftEntry {
  readonly buffer: EditorTextBuffer;
  readonly nativeMarkClean: () => void;
  revision: string | undefined;
  languageId?: string;
  byteLength: number;
  readOnly?: boolean;
  savedSnapshot: PieceTableSnapshot;
  missing: boolean;
  conflict: DocumentConflict | undefined;
  error: DraftOperationError | undefined;
  resolvingConflict: boolean;
  replacingFromDisk: boolean;
  pendingOperations: number;
  queue: Promise<void>;
  dispose: () => void;
}

interface AdapterDraftStore {
  readonly entries: Map<DocumentId, DocumentDraftEntry>;
  readonly listenersByDoc: Map<DocumentId, Set<() => void>>;
  readonly loads: Map<DocumentId, Promise<DocumentDraftEntry | undefined>>;
}

interface ExpandedEditWindow {
  bStart: number;
  bEnd: number;
  aStart: number;
  aEnd: number;
}

const adapterDraftStores = new WeakMap<EditorDocumentAdapter, AdapterDraftStore>();

function getAdapterStore(adapter: EditorDocumentAdapter): AdapterDraftStore {
  let store = adapterDraftStores.get(adapter);
  if (!store) {
    store = {
      entries: new Map<DocumentId, DocumentDraftEntry>(),
      listenersByDoc: new Map<DocumentId, Set<() => void>>(),
      loads: new Map(),
    };
    adapterDraftStores.set(adapter, store);
  }
  return store;
}

function notifyDoc(store: AdapterDraftStore, documentId: DocumentId): void {
  const listeners = store.listenersByDoc.get(documentId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Computes exact UTF-8 byte length matching TextEncoder (including 3-byte U+FFFD for unpaired surrogates). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
      continue;
    }
    if (code <= 0x7ff) {
      bytes += 2;
      continue;
    }
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
      bytes += 4;
      i += 1;
      continue;
    }
    bytes += 3;
  }
  return bytes;
}

/** Computes exact UTF-8 byte length of a normalized Singapore `DocumentTextSnapshot` without materializing. */
export function utf8ByteLengthOfSnapshot(snapshot: DocumentTextSnapshot): number {
  let bytes = 0;
  let pendingHigh = false;
  snapshot.forEachTextChunk((chunk) => {
    for (let i = 0; i < chunk.length; i += 1) {
      const code = chunk.charCodeAt(i);
      if (pendingHigh && isLowSurrogate(code)) {
        pendingHigh = false;
        bytes += 4;
        continue;
      }
      if (pendingHigh) {
        pendingHigh = false;
        bytes += 3;
      }
      if (code <= 0x7f) {
        bytes += 1;
        continue;
      }
      if (code <= 0x7ff) {
        bytes += 2;
        continue;
      }
      if (isHighSurrogate(code)) {
        pendingHigh = true;
        continue;
      }
      bytes += 3;
    }
  });
  if (pendingHigh) bytes += 3;
  return bytes;
}

/**
 * Computes exact incremental UTF-8 byte-length delta across a batch of edits without reading the
 * full document. First merges touching/overlapping edits into disjoint raw spans so surviving
 * outer boundaries are guaranteed intact in both snapshots, then expands each outer boundary by
 * 1 UTF-16 code unit when touching a pairing surrogate (`0xD800-0xDBFF` left, `0xDC00-0xDFFF` right).
 */
export function computeIncrementalUtf8Delta(
  before: DocumentTextSnapshot,
  after: DocumentTextSnapshot,
  edits: readonly TextEdit[],
): number {
  if (edits.length === 0) return 0;
  const sorted = edits.toSorted((a, b) => a.from - b.from || a.to - b.to);
  const windows: ExpandedEditWindow[] = [];
  let cumDelta = 0;

  for (const edit of sorted) {
    const bStart = edit.from;
    const bEnd = edit.to;
    const aStart = edit.from + cumDelta;
    const aEnd = aStart + edit.text.length;
    cumDelta += edit.text.length - (edit.to - edit.from);

    const prev = windows.at(-1);
    if (prev && bStart <= prev.bEnd) {
      prev.bEnd = Math.max(prev.bEnd, bEnd);
      prev.aEnd = Math.max(prev.aEnd, aEnd);
    } else {
      windows.push({ bStart, bEnd, aStart, aEnd });
    }
  }

  let byteDelta = 0;
  for (const window of windows) {
    if (
      window.bStart > 0 &&
      window.aStart > 0 &&
      isHighSurrogate(before.readRange(window.bStart - 1, window.bStart).charCodeAt(0))
    ) {
      window.bStart -= 1;
      window.aStart -= 1;
    }
    if (
      window.bEnd < before.length &&
      window.aEnd < after.length &&
      isLowSurrogate(before.readRange(window.bEnd, window.bEnd + 1).charCodeAt(0))
    ) {
      window.bEnd += 1;
      window.aEnd += 1;
    }
    const beforeSlice = before.readRange(window.bStart, window.bEnd);
    const afterSlice = after.readRange(window.aStart, window.aEnd);
    byteDelta += utf8ByteLength(afterSlice) - utf8ByteLength(beforeSlice);
  }
  return byteDelta;
}

export function getDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
): DocumentDraftEntry | undefined {
  return adapterDraftStores.get(adapter)?.entries.get(documentId);
}

/**
 * Returns whether the shared live `EditorTextBuffer` currently differs from its last acknowledged
 * saved checkpoint (`savedSnapshot`), handling undo back to a saved checkpoint even when newer
 * edits arrived during an async save.
 */
export function isDraftDirty(entry: DocumentDraftEntry): boolean {
  const current = entry.buffer.getSnapshot();
  if (current === entry.savedSnapshot) return false;
  return !pieceTableSnapshotsHaveSameText(current, entry.savedSnapshot);
}

function pruneClosedDraft(store: AdapterDraftStore, documentId: DocumentId): void {
  if (store.listenersByDoc.has(documentId)) return;
  store.loads.delete(documentId);
  const entry = store.entries.get(documentId);
  if (!entry || entry.pendingOperations > 0 || (!entry.missing && isDraftDirty(entry))) return;
  store.entries.delete(documentId);
  entry.dispose();
}

export function subscribeDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  listener: () => void,
): () => void {
  const store = getAdapterStore(adapter);
  let listeners = store.listenersByDoc.get(documentId);
  if (!listeners) {
    listeners = new Set();
    store.listenersByDoc.set(documentId, listeners);
  }
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    store.listenersByDoc.delete(documentId);
    // A pane remount in the same commit keeps its live buffer, including in StrictMode.
    queueMicrotask(() => pruneClosedDraft(store, documentId));
  };
}

function subscribeBuffer(
  store: AdapterDraftStore,
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  nativeIsDirty: () => boolean,
): () => void {
  return entry.buffer.subscribe((event: EditorTextBufferChange) => {
    if (entry.replacingFromDisk || event.change.edits.length === 0) return;
    entry.byteLength += computeIncrementalUtf8Delta(
      event.textSnapshotBefore,
      event.change.textSnapshot,
      event.change.edits,
    );
    if (!isDraftDirty(entry) && nativeIsDirty()) entry.nativeMarkClean();
    notifyDoc(store, documentId);
  });
}

interface DraftConflictWatch {
  readonly source: Subscribable<DocumentConflict | undefined>;
  readonly initial: DocumentConflict | undefined;
}

function readConflictSource(adapter: EditorDocumentAdapter, documentId: DocumentId): DraftConflictWatch {
  const source = adapter.getConflict(documentId);
  return { source, initial: source.getSnapshot() };
}

function subscribeConflict(
  store: AdapterDraftStore,
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  watch: DraftConflictWatch,
): () => void {
  let observed = watch.initial;
  const sync = () => {
    const next = watch.source.getSnapshot();
    if (next === observed) return;
    observed = next;
    if (!next || next.diskRevision === entry.revision) return;
    if (entry.conflict && entry.conflict.diskRevision === next.diskRevision) return;
    entry.conflict = next;
    notifyDoc(store, documentId);
  };
  const stop = watch.source.subscribe(sync);
  sync();
  return stop;
}

export function seedDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  doc: LoadedDocument,
  conflictWatch?: DraftConflictWatch,
): DocumentDraftEntry {
  const store = getAdapterStore(adapter);
  const existing = store.entries.get(documentId);
  if (existing) return existing;

  const buffer = createEditorTextBuffer(doc.text);
  const nativeMarkClean = buffer.markClean.bind(buffer);
  const nativeIsDirty = buffer.isDirty.bind(buffer);
  nativeMarkClean();
  const entry: DocumentDraftEntry = {
    buffer,
    nativeMarkClean,
    revision: doc.revision,
    languageId: doc.languageId,
    byteLength: utf8ByteLengthOfSnapshot(buffer.getTextSnapshot()),
    readOnly: doc.readOnly,
    savedSnapshot: buffer.getSnapshot(),
    missing: false,
    conflict: undefined,
    error: undefined,
    resolvingConflict: false,
    replacingFromDisk: false,
    pendingOperations: 0,
    queue: Promise.resolve(),
    dispose: () => {
      unsubscribeBuffer();
      unsubscribeConflict();
    },
  };
  Object.defineProperty(buffer, "isDirty", {
    value: () => isDraftDirty(entry),
    configurable: true,
  });
  Object.defineProperty(buffer, "markClean", {
    value: () => {
      entry.savedSnapshot = buffer.getSnapshot();
      nativeMarkClean();
      notifyDoc(store, documentId);
    },
    configurable: true,
  });
  store.entries.set(documentId, entry);
  const unsubscribeBuffer = subscribeBuffer(store, documentId, entry, nativeIsDirty);
  const unsubscribeConflict = subscribeConflict(
    store,
    documentId,
    entry,
    conflictWatch ?? readConflictSource(adapter, documentId),
  );
  notifyDoc(store, documentId);
  return entry;
}

export function loadDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
): Promise<DocumentDraftEntry | undefined> {
  const store = getAdapterStore(adapter);
  const entry = store.entries.get(documentId);
  if (entry) return Promise.resolve(entry);
  const pending = store.loads.get(documentId);
  if (pending) return pending;

  const loading = Promise.resolve()
    .then(async () => {
      const conflicts = readConflictSource(adapter, documentId);
      const doc = await adapter.loadDocument(documentId);
      if (store.loads.get(documentId) !== loading || !doc) return undefined;
      return seedDocumentDraft(adapter, documentId, doc, conflicts);
    })
    .finally(() => {
      if (store.loads.get(documentId) === loading) store.loads.delete(documentId);
    });
  store.loads.set(documentId, loading);
  return loading;
}

function replaceBufferFromDisk(entry: DocumentDraftEntry, doc: LoadedDocument | undefined): void {
  if (getDocumentMutationLeaseState(entry.buffer).isLeased) {
    throw new Error("The document is being updated. Try again.");
  }
  entry.replacingFromDisk = true;
  try {
    const snapshot = entry.buffer.getSnapshot();
    const text = doc?.text ?? "";
    if (snapshot.length > 0 || text.length > 0) {
      const selection = createSelectionSet([createAnchorSelection(snapshot, 0, 0)]);
      entry.buffer.applyEdits(selection, [{ from: 0, to: snapshot.length, text }], {
        history: "skip",
        origin: "external",
      });
    }
    entry.revision = doc?.revision;
    entry.languageId = doc?.languageId;
    entry.byteLength = utf8ByteLengthOfSnapshot(entry.buffer.getTextSnapshot());
    entry.readOnly = doc?.readOnly;
    entry.savedSnapshot = entry.buffer.getSnapshot();
    entry.missing = !doc;
    entry.nativeMarkClean();
    entry.buffer.clearHistory();
  } finally {
    entry.replacingFromDisk = false;
  }
}

function enqueueOperation(
  store: AdapterDraftStore,
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  operation: DraftOperation,
  run: () => Promise<DraftOperationResult>,
): Promise<DraftOperationResult> {
  entry.pendingOperations += 1;
  const result = entry.queue.then(async (): Promise<DraftOperationResult> => {
    entry.error = undefined;
    try {
      return await run();
    } catch (cause) {
      entry.error = {
        operation,
        message: cause instanceof Error ? cause.message : "Unexpected document adapter error",
      };
      return { status: "failed" };
    } finally {
      entry.pendingOperations -= 1;
      if (operation !== "save") entry.resolvingConflict = false;
      notifyDoc(store, documentId);
      pruneClosedDraft(store, documentId);
    }
  });
  entry.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function recordConflict(
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  outcome: RefusedWrite,
): DraftOperationResult {
  if (!entry.conflict || entry.conflict.diskRevision !== outcome.currentRevision) {
    entry.conflict = {
      documentId,
      diskText: outcome.currentText,
      diskRevision: outcome.currentRevision,
    };
  }
  return { status: "conflict", outcome };
}

async function persistSnapshot(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  expectedRevision: string | undefined,
): Promise<DraftOperationResult> {
  const previousConflict = entry.conflict;
  entry.buffer.breakTypingRun();
  const target = entry.buffer.getSnapshot();
  const outcome = await adapter.saveDocument(
    documentId,
    entry.buffer.materializeFullText(),
    expectedRevision,
  );
  if (!outcome.written) {
    if (entry.conflict && entry.conflict !== previousConflict) return { status: "conflict", outcome };
    return recordConflict(documentId, entry, outcome);
  }

  entry.revision = outcome.nextRevision;
  entry.savedSnapshot = target;
  if (!isDraftDirty(entry)) entry.nativeMarkClean();
  if (entry.conflict === previousConflict || entry.conflict?.diskRevision === entry.revision) {
    entry.conflict = undefined;
  }
  return { status: "saved" };
}

export function persistDocumentDraft(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
): Promise<DraftOperationResult> {
  const store = getAdapterStore(adapter);
  const entry = store.entries.get(documentId);
  if (!entry || entry.readOnly || entry.missing || entry.resolvingConflict) {
    return Promise.resolve({ status: "skipped" });
  }
  return enqueueOperation(store, documentId, entry, "save", async () => {
    if (entry.conflict || entry.resolvingConflict) return { status: "skipped" };
    return persistSnapshot(adapter, documentId, entry, entry.revision);
  });
}

async function takeDiskVersion(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  entry: DocumentDraftEntry,
  conflict: DocumentConflict,
  bufferRevision: number,
): Promise<DraftOperationResult> {
  const disk = await adapter.loadDocument(documentId);
  if (entry.conflict !== conflict) return { status: "skipped" };
  if (disk?.revision !== conflict.diskRevision) {
    return recordConflict(documentId, entry, {
      written: false,
      currentText: disk?.text,
      currentRevision: disk?.revision,
    });
  }
  if (entry.buffer.getRevision() !== bufferRevision) {
    throw new Error("The draft changed while the disk version was loading. Try again.");
  }
  replaceBufferFromDisk(entry, disk);
  entry.conflict = undefined;
  return { status: "reloaded" };
}

export function resolveDocumentConflict(
  adapter: EditorDocumentAdapter,
  documentId: DocumentId,
  conflict: DocumentConflict,
  choice: ConflictChoice,
): Promise<DraftOperationResult> {
  const store = getAdapterStore(adapter);
  const entry = store.entries.get(documentId);
  if (!entry || entry.conflict !== conflict || entry.resolvingConflict) {
    return Promise.resolve({ status: "skipped" });
  }
  if (choice === "keep-mine" && entry.readOnly) return Promise.resolve({ status: "skipped" });

  const bufferRevision = entry.buffer.getRevision();
  entry.resolvingConflict = true;
  notifyDoc(store, documentId);
  return enqueueOperation(store, documentId, entry, choice, async () => {
    if (entry.conflict !== conflict) return { status: "skipped" };
    if (choice === "keep-mine") return persistSnapshot(adapter, documentId, entry, conflict.diskRevision);
    return takeDiskVersion(adapter, documentId, entry, conflict, bufferRevision);
  });
}
