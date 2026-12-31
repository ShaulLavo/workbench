import {
  type DirEntry,
  type DirectoryLoadState,
  type EntryKind,
  type IndexedTreeDelta,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type LazyInvalidationEvent,
  type LazyInvalidationOperation,
  type OptimisticTreeMutation,
  type TreeOperationId,
} from '../core/portable-fs.js'
import {
  ancestorsOf,
  baseName,
  compareDirEntries,
  isSameOrInside,
  joinPath,
  normalizeTreePath,
  parentOf,
  isTreePath,
  isTreePathSegment,
} from './paths.js'

export type RawTreeEntry = string | { readonly path: string; readonly kind: EntryKind }

export interface PrepareFileTreeOptions {
  readonly revision?: number
  readonly loadedDirectoryPaths?: ReadonlySet<string>
}

/** Immutable pre-indexed tree representation enabling O(1) model remounts at 50k+ paths. */
export interface PreparedFileTreeInput {
  readonly revision: number
  readonly childrenByDir: ReadonlyMap<string, readonly DirEntry[]>
  readonly kindByPath: ReadonlyMap<string, EntryKind>
  readonly loadedDirectoryPaths: ReadonlySet<string>
  readonly entryCount: number
}

export interface PendingOptimisticEntry {
  readonly id: TreeOperationId
  readonly items: readonly TreeMutationItem[]
  /** Number of leading items acknowledged by the source. */
  readonly confirmedCount: number
}

type MoveMutation = Extract<OptimisticTreeMutation, { readonly kind: 'move' }>

export type TreeMutationItem =
  | Exclude<OptimisticTreeMutation, MoveMutation>
  | ({ readonly kind: 'move' } & MoveMutation['moves'][number])

export function treeMutationItems(
  mutations: readonly OptimisticTreeMutation[],
): TreeMutationItem[] {
  const items: TreeMutationItem[] = []
  for (const mutation of mutations) {
    if (mutation.kind !== 'move') {
      items.push(mutation)
      continue
    }
    for (const move of mutation.moves) items.push({ ...move, kind: 'move' })
  }
  return items
}

function snapshotChanges(
  snapshot: IndexedTreeSnapshot,
  current: number,
): readonly IndexedTreeDelta[] {
  const changes = snapshot.changes
  if (!changes || snapshot.revision <= current) return []
  const start = changes.findIndex((change) => change.nextRevision > current)
  if (start < 0) return []

  const unseen = changes.slice(start)
  let revision = current
  for (const change of unseen) {
    if (change.baseRevision !== revision || change.nextRevision <= revision) return []
    revision = change.nextRevision
  }
  return revision === snapshot.revision ? unseen : []
}

export type PatchApplyResult =
  | { readonly status: 'applied'; readonly revision: number }
  | { readonly status: 'obsolete' }
  | { readonly status: 'resync-required'; readonly reason: 'reset' | 'revision-gap' }

interface MutableLayer {
  readonly children: Map<string, DirEntry[]>
  readonly kinds: Map<string, EntryKind>
  readonly loaded: Set<string>
  readonly edits?: Map<string, Map<string, DirEntry>>
}

function ensureDirSlot(childrenByDir: Map<string, DirEntry[]>, dirPath: string): DirEntry[] {
  let list = childrenByDir.get(dirPath)
  if (!list) {
    list = []
    childrenByDir.set(dirPath, list)
  }
  return list
}

function indexPath(
  layer: Pick<MutableLayer, 'children' | 'kinds'>,
  rawPath: string,
  kind: EntryKind,
): void {
  let path = normalizeTreePath(rawPath)
  if (!isTreePath(path)) return
  while (path) {
    const existing = layer.kinds.get(path)
    if (existing === 'directory' || existing === kind) return
    const parent = parentOf(path)
    const entry = { name: baseName(path), kind }
    const children = ensureDirSlot(layer.children, parent)
    if (existing === 'file') promotePreparedChild(children, entry)
    else children.push(entry)
    layer.kinds.set(path, kind)
    if (kind === 'directory') ensureDirSlot(layer.children, path)
    path = parent
    kind = 'directory'
  }
}

function promotePreparedChild(children: DirEntry[], entry: DirEntry): void {
  const index = children.findIndex((child) => child.name === entry.name)
  if (index >= 0) children[index] = entry
}

/**
 * Builds an immutable, pre-sorted index. An explicit directory or an entry with descendants
 * takes precedence over a file at the same path, regardless of input order.
 */
export function prepareFileTreeInput(
  entries: readonly RawTreeEntry[],
  options?: PrepareFileTreeOptions,
): PreparedFileTreeInput {
  const childrenByDir = new Map<string, DirEntry[]>([['', []]])
  const kindByPath = new Map<string, EntryKind>()
  const layer = { children: childrenByDir, kinds: kindByPath }

  for (const item of entries) {
    if (typeof item === 'string') {
      indexPath(layer, item, item.endsWith('/') ? 'directory' : 'file')
      continue
    }
    indexPath(layer, item.path, item.kind)
  }

  for (const list of childrenByDir.values()) {
    if (list.length > 1) list.sort(compareDirEntries)
  }

  const loaded = options?.loadedDirectoryPaths
    ? new Set(
        Array.from(options.loadedDirectoryPaths, normalizeTreePath).filter((dir) =>
          childrenByDir.has(dir),
        ),
      )
    : new Set(childrenByDir.keys())
  return {
    revision: options?.revision ?? 0,
    childrenByDir,
    kindByPath,
    loadedDirectoryPaths: loaded,
    entryCount: kindByPath.size,
  }
}

function insertSorted(list: DirEntry[], entry: DirEntry): void {
  const existingIdx = list.findIndex((item) => item.name === entry.name)
  if (existingIdx !== -1) {
    const previousKind = list[existingIdx]?.kind
    list[existingIdx] = entry
    if (previousKind !== entry.kind) list.sort(compareDirEntries)
    return
  }
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const midEntry = list[mid]
    if (midEntry && compareDirEntries(midEntry, entry) < 0) lo = mid + 1
    else hi = mid
  }
  list.splice(lo, 0, entry)
}

function editChildren(layer: MutableLayer, dir: string): Map<string, DirEntry> | undefined {
  const edits = layer.edits
  if (!edits) return undefined
  let entries = edits.get(dir)
  if (!entries) {
    entries = new Map((layer.children.get(dir) ?? []).map((entry) => [entry.name, entry]))
    edits.set(dir, entries)
  }
  return entries
}

function putChild(layer: MutableLayer, dir: string, entry: DirEntry): void {
  const edits = editChildren(layer, dir)
  if (edits) edits.set(entry.name, entry)
  else insertSorted(ensureDirSlot(layer.children, dir), entry)
}

function removeChild(layer: MutableLayer, dir: string, name: string): void {
  const edits = editChildren(layer, dir)
  if (edits) {
    edits.delete(name)
    return
  }
  const list = layer.children.get(dir)
  const idx = list?.findIndex((entry) => entry.name === name) ?? -1
  if (idx !== -1) list?.splice(idx, 1)
}

function childrenInLayer(layer: MutableLayer, dir: string): Iterable<DirEntry> {
  return layer.edits?.get(dir)?.values() ?? layer.children.get(dir) ?? []
}

function cloneLayer(
  childrenSrc: ReadonlyMap<string, readonly DirEntry[]>,
  kindsSrc: ReadonlyMap<string, EntryKind>,
  loadedSrc: ReadonlySet<string>,
): MutableLayer {
  const children = new Map<string, DirEntry[]>()
  for (const [dir, list] of childrenSrc) {
    children.set(dir, list.slice())
  }
  return {
    children,
    kinds: new Map(kindsSrc),
    loaded: new Set(loadedSrc),
  }
}

function createPathInLayer(layer: MutableLayer, path: string, kind: EntryKind): void {
  if (!path || !isTreePath(path)) return
  if (layer.kinds.get(path) === 'directory' && kind === 'file') return
  layer.kinds.set(path, kind)
  if (kind === 'directory') {
    ensureDirSlot(layer.children, path)
    layer.loaded.add(path)
  }
  let childPath = path
  let childKind: EntryKind = kind
  while (true) {
    const parent = parentOf(childPath)
    putChild(layer, parent, { name: baseName(childPath), kind: childKind })
    if (parent === '') break
    if (layer.kinds.get(parent) === 'directory') break
    layer.kinds.set(parent, 'directory')
    ensureDirSlot(layer.children, parent)
    childPath = parent
    childKind = 'directory'
  }
}

function deleteLayerChildren(layer: MutableLayer, current: string, stack: string[]): void {
  const entries = childrenInLayer(layer, current)
  layer.children.delete(current)
  layer.edits?.delete(current)
  layer.loaded.delete(current)
  for (const entry of entries) {
    const child = joinPath(current, entry.name)
    layer.kinds.delete(child)
    if (entry.kind === 'directory') stack.push(child)
  }
}

function appendSubtreeChildren(
  layer: MutableLayer,
  current: string,
  prefixLen: number,
  entries: { readonly rel: string; readonly kind: EntryKind }[],
  stack: string[],
): void {
  for (const child of childrenInLayer(layer, current)) {
    const childPath = joinPath(current, child.name)
    entries.push({ rel: childPath.slice(prefixLen), kind: child.kind })
    if (child.kind === 'directory') stack.push(childPath)
  }
}

function pruneSetExcept(target: Set<string>, retained: ReadonlySet<string>): void {
  for (const item of Array.from(target)) {
    if (!retained.has(item)) target.delete(item)
  }
}

function deleteSubtreeInLayer(layer: MutableLayer, path: string): void {
  if (!path || !isTreePath(path)) return
  const kind = layer.kinds.get(path)
  removeChild(layer, parentOf(path), baseName(path))
  layer.kinds.delete(path)
  layer.loaded.delete(path)
  if (kind !== 'directory' && !layer.children.has(path)) return

  const stack: string[] = [path]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current !== undefined) deleteLayerChildren(layer, current, stack)
  }
}

function collectSubtreeFromLayer(
  layer: MutableLayer,
  rootPath: string,
): { readonly rel: string; readonly kind: EntryKind }[] {
  const entries: { readonly rel: string; readonly kind: EntryKind }[] = []
  const rootKind = layer.kinds.get(rootPath)
  if (!rootKind) return entries
  if (rootKind === 'file') return [{ rel: '', kind: 'file' }]

  entries.push({ rel: '', kind: 'directory' })
  const stack: string[] = [rootPath]
  const prefixLen = rootPath.length + 1
  while (stack.length > 0) {
    const current = stack.pop()
    if (current !== undefined) appendSubtreeChildren(layer, current, prefixLen, entries, stack)
  }
  return entries
}

function isValidMove(from: string, to: string): boolean {
  return Boolean(from && to && isTreePath(from) && isTreePath(to) && !isSameOrInside(to, from))
}

function applyMutationToLayer(layer: MutableLayer, mutation: TreeMutationItem): void {
  if (mutation.kind === 'create') {
    createPathInLayer(layer, normalizeTreePath(mutation.path), mutation.entryKind)
    return
  }
  if (mutation.kind === 'delete') {
    deleteSubtreeInLayer(layer, normalizeTreePath(mutation.path))
    return
  }
  const from = normalizeTreePath(mutation.from)
  const to = normalizeTreePath(mutation.to)
  if (!isValidMove(from, to)) return
  const subtree =
    mutation.entryKind === 'file' && layer.kinds.get(from) === 'directory'
      ? [{ rel: '', kind: 'file' as const }]
      : collectSubtreeFromLayer(layer, from)
  if (mutation.kind === 'move') deleteSubtreeInLayer(layer, from)
  if (subtree.length === 0) {
    if (mutation.kind === 'duplicate' || !layer.kinds.has(to))
      createPathInLayer(layer, to, mutation.entryKind)
    return
  }
  for (const item of subtree) {
    createPathInLayer(layer, item.rel ? `${to}/${item.rel}` : to, item.kind)
  }
}

function applyMutationsToLayer(layer: MutableLayer, mutations: readonly TreeMutationItem[]): void {
  if (mutations.length < 2) {
    const edit = mutations[0]
    if (edit) applyMutationToLayer(layer, edit)
    return
  }
  batchChildren(layer, (batch) => {
    for (const mutation of mutations) applyMutationToLayer(batch, mutation)
  })
}

function batchChildren(layer: MutableLayer, apply: (batch: MutableLayer) => void): void {
  const edits = new Map<string, Map<string, DirEntry>>()
  apply({ ...layer, edits })
  for (const [parent, entries] of edits) {
    const sorted = Array.from(entries.values())
    sorted.sort(compareDirEntries)
    layer.children.set(parent, sorted)
  }
}

function samePath(first: string, second: string): boolean {
  return normalizeTreePath(first) === normalizeTreePath(second)
}

function matchesIndexedItem(pending: TreeMutationItem, published: TreeMutationItem): boolean {
  if (pending.kind === 'delete')
    return published.kind === 'delete' && samePath(pending.path, published.path)
  if (published.kind === 'delete' || pending.entryKind !== published.entryKind) return false
  if (pending.kind === 'create')
    return published.kind === 'create' && samePath(pending.path, published.path)
  return (
    published.kind === pending.kind &&
    samePath(pending.from, published.from) &&
    samePath(pending.to, published.to)
  )
}

function matchesLazyItem(pending: TreeMutationItem, published: LazyInvalidationOperation): boolean {
  if (published.kind === 'remove') {
    return pending.kind === 'delete' && normalizeTreePath(pending.path) === published.path
  }
  return (
    pending.kind === 'move' &&
    normalizeTreePath(pending.from) === published.from &&
    normalizeTreePath(pending.to) === published.to
  )
}

interface PendingBatch extends PendingOptimisticEntry {
  confirmedCount: number
}

function normalizeLazyOperation(
  op: LazyInvalidationOperation,
): LazyInvalidationOperation | undefined {
  if (op.kind === 'remove') {
    const path = normalizeTreePath(op.path)
    return path && isTreePath(path) ? { kind: 'remove', path } : undefined
  }
  const from = normalizeTreePath(op.from)
  const to = normalizeTreePath(op.to)
  return isValidMove(from, to) ? { kind: 'move', from, to } : undefined
}

export function normalizeLazyOperations(
  operations: readonly LazyInvalidationOperation[],
): LazyInvalidationOperation[] {
  const ops: LazyInvalidationOperation[] = []
  for (const op of operations) {
    const normalized = normalizeLazyOperation(op)
    if (normalized) ops.push(normalized)
  }
  return ops
}

interface IndexedPathOperation {
  readonly index: number
  readonly operation: LazyInvalidationOperation
}

function nextOperationAt(
  operations: readonly IndexedPathOperation[],
  start: number,
): IndexedPathOperation | undefined {
  let low = 0
  let high = operations.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if ((operations[mid]?.index ?? Infinity) < start) low = mid + 1
    else high = mid
  }
  return operations[low]
}

export function createPathRebaser(
  operations: readonly LazyInvalidationOperation[],
): (path: string) => string | undefined {
  if (operations.length === 0) return (path) => path
  const byPath = new Map<string, IndexedPathOperation[]>()
  for (const [index, operation] of operations.entries()) {
    const path = operation.kind === 'remove' ? operation.path : operation.from
    const existing = byPath.get(path)
    if (existing) existing.push({ index, operation })
    else byPath.set(path, [{ index, operation }])
  }
  function nextOperation(path: string, start: number): IndexedPathOperation | undefined {
    let earliest: IndexedPathOperation | undefined
    for (let ancestor = path; ancestor; ancestor = parentOf(ancestor)) {
      const atPath = byPath.get(ancestor)
      if (!atPath) continue
      const next = nextOperationAt(atPath, start)
      if (next && (!earliest || next.index < earliest.index)) earliest = next
    }
    return earliest
  }
  return (path) => {
    let current = path
    let next = nextOperation(current, 0)
    while (next) {
      if (next.operation.kind === 'remove') return undefined
      current = next.operation.to + current.slice(next.operation.from.length)
      next = nextOperation(current, next.index + 1)
    }
    return current
  }
}

function deleteLazyStatesUnder(
  lazyStates: Map<string, DirectoryLoadState>,
  rootPath: string,
): void {
  for (const key of Array.from(lazyStates.keys())) {
    if (isSameOrInside(key, rootPath)) lazyStates.delete(key)
  }
}

function deletePathsUnder(paths: Set<string>, rootPath: string): void {
  for (const key of Array.from(paths)) {
    if (isSameOrInside(key, rootPath)) paths.delete(key)
  }
}

function moveSubtreeInLayerPreservingLoaded(
  layer: MutableLayer,
  lazyStates: Map<string, DirectoryLoadState>,
  retainedDirs: Set<string>,
  from: string,
  to: string,
): void {
  const subtree = collectSubtreeFromLayer(layer, from)
  if (subtree.length === 0) return

  const loadedRelDirs = new Set<string>()
  const retainedRelDirs = new Set<string>()
  const savedLazyStates = new Map<string, DirectoryLoadState>()
  for (const item of subtree) {
    if (item.kind !== 'directory') continue
    const srcPath = item.rel ? `${from}/${item.rel}` : from
    if (layer.loaded.has(srcPath)) loadedRelDirs.add(item.rel)
    if (retainedDirs.has(srcPath)) retainedRelDirs.add(item.rel)
    const lazyState = lazyStates.get(srcPath)
    if (lazyState) savedLazyStates.set(item.rel, lazyState)
  }

  deleteSubtreeInLayer(layer, from)
  deleteLazyStatesUnder(lazyStates, from)
  deletePathsUnder(retainedDirs, from)

  for (const item of subtree) {
    const destPath = item.rel ? `${to}/${item.rel}` : to
    createPathInLayer(layer, destPath, item.kind)
    if (item.kind !== 'directory') continue
    if (!loadedRelDirs.has(item.rel)) layer.loaded.delete(destPath)
    if (retainedRelDirs.has(item.rel)) retainedDirs.add(destPath)
    const savedState = savedLazyStates.get(item.rel)
    if (savedState) lazyStates.set(destPath, savedState)
  }
}

const ROOT_ONLY: ReadonlySet<string> = new Set([''])

function applyCommittedLazyOperation(
  batch: MutableLayer,
  lazyStates: Map<string, DirectoryLoadState>,
  retainedDirs: Set<string>,
  op: LazyInvalidationOperation,
): void {
  if (op.kind === 'move') {
    moveSubtreeInLayerPreservingLoaded(batch, lazyStates, retainedDirs, op.from, op.to)
    return
  }
  if (op.kind !== 'remove') return
  deleteSubtreeInLayer(batch, op.path)
  deleteLazyStatesUnder(lazyStates, op.path)
  deletePathsUnder(retainedDirs, op.path)
}

function applyCommittedLazyOperations(
  layer: MutableLayer,
  lazyStates: Map<string, DirectoryLoadState>,
  retainedDirs: Set<string>,
  operations: readonly LazyInvalidationOperation[],
): void {
  if (operations.length === 0) return
  batchChildren(layer, (batch) => {
    for (const op of operations) applyCommittedLazyOperation(batch, lazyStates, retainedDirs, op)
  })
}

function pruneCollapsedSubtrees(layer: MutableLayer, retainedDirs: ReadonlySet<string>): void {
  for (const dir of Array.from(layer.children.keys())) {
    if (retainedDirs.has(dir)) continue
    const entries = layer.children.get(dir)
    if (!entries) continue
    layer.children.delete(dir)
    layer.edits?.delete(dir)
    for (const entry of entries) {
      deleteSubtreeInLayer(layer, joinPath(dir, entry.name))
    }
  }
}

// Only current listings can confirm absence. Weak keys let a standalone index drop old listings.
const changedListings = new WeakMap<FileTreeIndex, WeakSet<DirectoryLoadState>>()

export function takeChangedListings(index: FileTreeIndex): WeakSet<DirectoryLoadState> | undefined {
  const listings = changedListings.get(index)
  if (listings) changedListings.delete(index)
  return listings
}

/**
 * Clean-room MIT tree index keeping confirmed state strictly separated from pending optimistic
 * overlays so concurrent confirmed patches survive optimistic rollbacks without loss.
 */
export class FileTreeIndex {
  private base: PreparedFileTreeInput
  private confirmedOverlay: MutableLayer | null = null
  private optimisticOverlay: MutableLayer | null = null
  private readonly lazyStates = new Map<string, DirectoryLoadState>()
  private readonly retainedDirs = new Set<string>()
  private readonly pendingOptimistic = new Map<TreeOperationId, PendingBatch>()
  private operationPrefix: string | undefined
  private operationSequence = 0
  private optimisticRevision = 0
  private confirmedSnapshotCache: IndexedTreeSnapshot | null = null

  constructor(prepared?: PreparedFileTreeInput) {
    this.base = prepared ?? prepareFileTreeInput([])
  }

  static fromPaths(
    paths: readonly RawTreeEntry[],
    options?: PrepareFileTreeOptions,
  ): FileTreeIndex {
    return new FileTreeIndex(prepareFileTreeInput(paths, options))
  }

  static fromSnapshot(snapshot: IndexedTreeSnapshot): FileTreeIndex {
    return new FileTreeIndex(
      prepareFileTreeInput(snapshot.entries, {
        revision: snapshot.revision,
        loadedDirectoryPaths: snapshot.loadedDirectoryPaths,
      }),
    )
  }

  get revision(): number {
    return this.base.revision
  }

  get entryCount(): number {
    return this.activeKinds().size
  }

  get hasPendingOptimistic(): boolean {
    return this.pendingOptimistic.size > 0
  }

  get optimisticVersion(): number {
    return this.optimisticRevision
  }

  getPendingOptimistic(): readonly PendingOptimisticEntry[] {
    return Array.from(this.pendingOptimistic.values(), ({ id, items, confirmedCount }) => ({
      id,
      items,
      confirmedCount,
    }))
  }

  private confirmedChildren(): ReadonlyMap<string, readonly DirEntry[]> {
    return this.confirmedOverlay?.children ?? this.base.childrenByDir
  }

  private confirmedKinds(): ReadonlyMap<string, EntryKind> {
    return this.confirmedOverlay?.kinds ?? this.base.kindByPath
  }

  private confirmedLoaded(): ReadonlySet<string> {
    return this.confirmedOverlay?.loaded ?? this.base.loadedDirectoryPaths
  }

  private activeChildren(): ReadonlyMap<string, readonly DirEntry[]> {
    return this.optimisticOverlay?.children ?? this.confirmedChildren()
  }

  private activeKinds(): ReadonlyMap<string, EntryKind> {
    return this.optimisticOverlay?.kinds ?? this.confirmedKinds()
  }

  private activeLoaded(): ReadonlySet<string> {
    return this.optimisticOverlay?.loaded ?? this.confirmedLoaded()
  }

  private ensureConfirmedMutable(): MutableLayer {
    this.confirmedSnapshotCache = null
    this.confirmedOverlay ??= cloneLayer(
      this.base.childrenByDir,
      this.base.kindByPath,
      this.base.loadedDirectoryPaths,
    )
    return this.confirmedOverlay
  }

  private rebuildOptimisticOverlay(): void {
    this.optimisticRevision += 1
    let layer: MutableLayer | null = null
    for (const entry of this.pendingOptimistic.values()) {
      if (entry.confirmedCount === entry.items.length) continue
      layer ??= cloneLayer(this.confirmedChildren(), this.confirmedKinds(), this.confirmedLoaded())
      applyMutationsToLayer(layer, entry.items.slice(entry.confirmedCount))
    }
    this.optimisticOverlay = layer
  }

  getChildren(dirPath: string): readonly DirEntry[] {
    return this.activeChildren().get(dirPath) ?? []
  }

  getKind(treePath: string): EntryKind | undefined {
    return this.activeKinds().get(treePath)
  }

  getConfirmedKind(treePath: string): EntryKind | undefined {
    return this.confirmedKinds().get(treePath)
  }

  getConfirmedEntry(path: string): DirEntry | undefined {
    const kind = this.getConfirmedKind(path)
    if (!kind) return undefined
    const target = { name: baseName(path), kind }
    const siblings = this.confirmedChildren().get(parentOf(path)) ?? []
    let low = 0
    let high = siblings.length
    while (low < high) {
      const mid = (low + high) >>> 1
      const entry = siblings[mid]
      if (!entry) return undefined
      const order = compareDirEntries(entry, target)
      if (order === 0) return entry
      if (order < 0) low = mid + 1
      else high = mid
    }
    return undefined
  }

  hasPath(treePath: string): boolean {
    return this.activeKinds().has(treePath)
  }

  isDirectoryLoaded(dirPath: string): boolean {
    if (dirPath === '') return true
    const lazy = this.lazyStates.get(dirPath)
    if (lazy) return lazy.status === 'loaded'
    return this.activeLoaded().has(dirPath)
  }

  getDirectoryLoadState(dirPath: string): DirectoryLoadState {
    const lazy = this.lazyStates.get(dirPath)
    if (lazy) return lazy
    if (dirPath === '' || this.activeLoaded().has(dirPath)) {
      return { status: 'loaded', entries: this.getChildren(dirPath) }
    }
    return { status: 'idle' }
  }

  hasRetainedDirectory(dirPath: string): boolean {
    const normalized = normalizeTreePath(dirPath)
    return isTreePath(normalized) && this.retainedDirs.has(normalized)
  }

  isDirectoryConfirmedLoaded(dirPath: string): boolean {
    const lazy = this.lazyStates.get(dirPath)
    if (lazy) return lazy.status === 'loaded'
    return this.confirmedLoaded().has(dirPath)
  }

  /** Returns `target` overlaid with this index's unconfirmed optimistic mutations. */
  applyPendingOptimistic(target: FileTreeIndex): FileTreeIndex {
    if (this.pendingOptimistic.size === 0) return target
    let layer: MutableLayer | null = null
    for (const entry of this.pendingOptimistic.values()) {
      if (entry.confirmedCount === entry.items.length) continue
      layer ??= cloneLayer(target.activeChildren(), target.activeKinds(), target.activeLoaded())
      applyMutationsToLayer(layer, entry.items.slice(entry.confirmedCount))
    }
    if (!layer) return target
    return new FileTreeIndex({
      revision: target.revision,
      childrenByDir: layer.children,
      kindByPath: layer.kinds,
      loadedDirectoryPaths: layer.loaded,
      entryCount: layer.kinds.size,
    })
  }

  /** Replaces confirmed state with a pre-built input without re-indexing. */
  replacePreparedInput(prepared: PreparedFileTreeInput): void {
    this.base = prepared
    this.confirmedOverlay = null
    this.confirmedSnapshotCache = null
    this.retainedDirs.clear()
    changedListings.delete(this)
    this.rebuildOptimisticOverlay()
  }

  reset(): void {
    this.pendingOptimistic.clear()
    this.lazyStates.clear()
    this.replacePreparedInput(prepareFileTreeInput([]))
  }

  /** Replaces the confirmed index and acknowledges ordered edits included in the snapshot. */
  replaceSnapshot(
    snapshot: IndexedTreeSnapshot,
    onChanges?: (items: readonly TreeMutationItem[]) => void,
  ): boolean {
    if (snapshot.revision < this.revision) return false
    const prepared = prepareFileTreeInput(snapshot.entries, {
      revision: snapshot.revision,
      loadedDirectoryPaths: snapshot.loadedDirectoryPaths,
    })
    const changes = snapshotChanges(snapshot, this.revision)
    const confirmed: TreeMutationItem[] = []
    for (const change of changes) {
      const items = treeMutationItems(change.kind === 'batch' ? change.mutations : [change])
      this.confirmPendingItems(change.operationId, items, matchesIndexedItem)
      for (const item of items) confirmed.push(item)
    }

    this.replacePreparedInput(prepared)
    if (confirmed.length > 0) onChanges?.(confirmed)
    return true
  }

  /** Applies an ordered incremental patch to confirmed state. */
  applyPatch(patch: IndexedTreePatch): PatchApplyResult {
    if (patch.kind === 'reset') return { status: 'resync-required', reason: 'reset' }
    if (patch.nextRevision <= this.revision) return { status: 'obsolete' }
    if (patch.baseRevision !== this.revision) {
      return { status: 'resync-required', reason: 'revision-gap' }
    }
    const items = treeMutationItems(patch.kind === 'batch' ? patch.mutations : [patch])
    applyMutationsToLayer(this.ensureConfirmedMutable(), items)
    this.base = { ...this.base, revision: patch.nextRevision }
    this.confirmPendingItems(patch.operationId, items, matchesIndexedItem)
    this.rebuildOptimisticOverlay()
    return { status: 'applied', revision: patch.nextRevision }
  }

  private confirmPendingItems<T>(
    id: TreeOperationId | undefined,
    items: readonly T[],
    matches: (pending: TreeMutationItem, published: T) => boolean,
  ): void {
    const pending = id === undefined ? undefined : this.pendingOptimistic.get(id)
    if (!pending) return
    for (const published of items) {
      const next = pending.items[pending.confirmedCount]
      if (!next) return
      if (matches(next, published)) pending.confirmedCount += 1
    }
  }

  /** Projects the batch once and returns an ID owned by this index, across views and remounts. */
  beginOptimistic(mutations: readonly OptimisticTreeMutation[]): TreeOperationId {
    this.operationPrefix ??= globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')
    const id = `${this.operationPrefix}-${++this.operationSequence}`
    this.pendingOptimistic.set(id, {
      id,
      items: treeMutationItems(mutations),
      confirmedCount: 0,
    })
    this.rebuildOptimisticOverlay()
    return id
  }

  /** Settles this exact batch, committing successful edits locally only without a source stream. */
  finishOptimistic(
    id: TreeOperationId,
    localEdits: readonly OptimisticTreeMutation[] = [],
  ): PendingOptimisticEntry | undefined {
    const pending = this.pendingOptimistic.get(id)
    if (!pending) return undefined
    this.pendingOptimistic.delete(id)
    if (localEdits.length > 0)
      applyMutationsToLayer(this.ensureConfirmedMutable(), treeMutationItems(localEdits))
    if (localEdits.length > 0 || pending.confirmedCount < pending.items.length) {
      this.rebuildOptimisticOverlay()
    }
    return pending
  }

  private isStaleLazyDirectoryTarget(normalized: string): boolean {
    if (normalized === '') return false
    const kinds = this.confirmedKinds()
    const loaded = this.confirmedLoaded()
    const currentKind = kinds.get(normalized)
    if (currentKind && currentKind !== 'directory') return true

    const chain = ancestorsOf(normalized).concat([normalized])
    for (let i = 0; i < chain.length; i += 1) {
      const segmentPath = chain[i]
      if (!segmentPath) continue
      const segKind = kinds.get(segmentPath)
      if (segKind && segKind !== 'directory') return true
      const parentPath = i === 0 ? '' : (chain[i - 1] ?? '')
      if (loaded.has(parentPath) && segKind !== 'directory') return true
    }
    return false
  }

  private deleteLazyStatesUnder(oldPath: string): void {
    for (const key of Array.from(this.lazyStates.keys())) {
      if (key === oldPath || key.startsWith(`${oldPath}/`)) {
        this.lazyStates.delete(key)
      }
    }
  }

  /** Updates a single directory's lazy load state. */
  setLazyDirectoryState(dirPath: string, state: DirectoryLoadState): void {
    const normalized = normalizeTreePath(dirPath)
    if (!isTreePath(normalized) || this.isStaleLazyDirectoryTarget(normalized)) return
    if (state.status !== 'loaded') {
      this.lazyStates.set(normalized, state)
      if (state.status === 'error') this.retainedDirs.delete(normalized)
      return
    }

    const layer = this.ensureConfirmedMutable()
    const previous = layer.children.get(normalized) ?? []
    layer.children.delete(normalized)
    const nextKindByName = new Map<string, DirEntry>()
    for (const entry of state.entries) {
      if (!isTreePathSegment(entry.name) || nextKindByName.get(entry.name)?.kind === 'directory')
        continue
      nextKindByName.set(entry.name, entry)
    }

    // A reset can evict a collapsed directory's children before its next listing arrives.
    let checkPaths = previous.length === 0 && !this.retainedDirs.has(normalized)
    for (const old of previous) {
      const nextKind = nextKindByName.get(old.name)?.kind
      const removedOrDemoted =
        nextKind === undefined || (old.kind === 'directory' && nextKind !== 'directory')
      if (!removedOrDemoted) continue
      checkPaths = true
      const oldPath = joinPath(normalized, old.name)
      deleteSubtreeInLayer(layer, oldPath)
      this.deleteLazyStatesUnder(oldPath)
      deletePathsUnder(this.retainedDirs, oldPath)
    }

    const sorted = Array.from(nextKindByName.values())
    sorted.sort(compareDirEntries)
    const loaded: DirectoryLoadState = { status: 'loaded', entries: sorted }
    this.lazyStates.set(normalized, loaded)
    if (checkPaths) {
      const listings = changedListings.get(this) ?? new WeakSet<DirectoryLoadState>()
      listings.add(loaded)
      changedListings.set(this, listings)
    }
    this.retainedDirs.add(normalized)
    layer.children.set(normalized, sorted)
    layer.loaded.add(normalized)
    if (normalized) layer.kinds.set(normalized, 'directory')
    for (const entry of sorted) {
      const childPath = joinPath(normalized, entry.name)
      layer.kinds.set(childPath, entry.kind)
      if (entry.kind === 'directory' && !layer.children.has(childPath)) {
        layer.children.set(childPath, [])
      }
    }
    this.rebuildOptimisticOverlay()
  }

  /** Handles lazy invalidation events by clearing stale directory caches and removed paths. */
  applyLazyInvalidation(
    event: LazyInvalidationEvent,
    operations: readonly LazyInvalidationOperation[] = normalizeLazyOperations(event.operations),
    retainedDirectories: ReadonlySet<string> = ROOT_ONLY,
  ): void {
    this.confirmPendingItems(event.operationId, operations, matchesLazyItem)
    const layer = this.ensureConfirmedMutable()
    applyCommittedLazyOperations(layer, this.lazyStates, this.retainedDirs, operations)
    if (event.reset) {
      this.lazyStates.clear()
      layer.loaded.clear()
      pruneCollapsedSubtrees(layer, retainedDirectories)
      pruneSetExcept(this.retainedDirs, retainedDirectories)
      this.rebuildOptimisticOverlay()
      return
    }
    for (const dir of event.directories) {
      const normalized = normalizeTreePath(dir)
      this.lazyStates.delete(normalized)
      layer.loaded.delete(normalized)
    }
    this.rebuildOptimisticOverlay()
  }

  toConfirmedSnapshot(): IndexedTreeSnapshot {
    if (this.confirmedSnapshotCache) return this.confirmedSnapshotCache
    const entries: { readonly path: string; readonly kind: EntryKind }[] = []
    for (const [path, kind] of this.confirmedKinds()) {
      entries.push({ path, kind })
    }
    this.confirmedSnapshotCache = {
      revision: this.base.revision,
      entries,
      loadedDirectoryPaths: new Set(this.confirmedLoaded()),
    }
    return this.confirmedSnapshotCache
  }
}
