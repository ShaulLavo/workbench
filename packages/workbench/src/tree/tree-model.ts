import type {
  DirectoryLoadState,
  EntryKind,
  FileTreeGitState,
  FileTreeSourceAdapter,
  GitStatusCode,
  IndexedTreePatch,
  IndexedTreeSnapshot,
  LazyInvalidationEvent,
  LazyInvalidationOperation,
  OptimisticTreeMutation,
  TreeOperationId,
} from '../core/portable-fs.js'
import type { Subscribable } from '../core/subscribable.js'
import {
  createPathRebaser,
  normalizeLazyOperations,
  FileTreeIndex,
  prepareFileTreeInput,
  takeNewListings,
  treeMutationItems,
  type PatchApplyResult,
  type PreparedFileTreeInput,
  type RawTreeEntry,
  type TreeMutationItem,
} from './index-store.js'
import {
  ancestorsOf,
  compareDirEntries,
  isInside,
  joinPath,
  isSameOrInside,
  normalizeTreePath,
  parentOf,
} from './paths.js'

export type TreeDraft =
  | {
      readonly mode: 'create'
      readonly text: string
      readonly kind: EntryKind
      readonly parent: string
    }
  | { readonly mode: 'rename'; readonly text: string; readonly path: string }

export interface FolderSegment {
  readonly name: string
  readonly path: string
}

export type SelectionPillEdge = 'single' | 'start' | 'middle' | 'end'

export interface TreeEntryRow {
  readonly type: 'entry'
  readonly key: string
  readonly path: string
  readonly name: string
  readonly kind: EntryKind
  readonly depth: number
  readonly expanded: boolean
  readonly loading: boolean
  readonly editing: boolean
  readonly ancestorPaths: readonly string[]
  readonly segments?: readonly FolderSegment[]
  readonly contextOnly?: boolean
  readonly gitStatus?: GitStatusCode
  readonly hasChangedDescendant?: boolean
  readonly ignored?: boolean
}

export interface TreeDraftRow {
  readonly type: 'draft'
  readonly key: string
  readonly parent: string
  readonly kind: EntryKind
  readonly depth: number
  readonly ancestorPaths: readonly string[]
}

export interface TreeStatusRow {
  readonly type: 'loading' | 'error'
  readonly key: string
  readonly directory: string
  readonly depth: number
  readonly ancestorPaths: readonly string[]
  readonly message: string
  readonly retryable?: boolean
}

export type TreeRow = TreeEntryRow | TreeDraftRow | TreeStatusRow

/** Cached structural tree projection shared across focus and selection updates. */
export interface TreeProjection {
  readonly rows: readonly TreeRow[]
  readonly entries: readonly TreeEntryRow[]
  readonly firstEntryRowIndex: number
  readonly draftRowIndex: number
  readonly editingRowIndex: number
  readonly rowIndexByPath: ReadonlyMap<string, number>
  readonly entryIndexByPath: ReadonlyMap<string, number>
}

export interface VisibleTreeOptions {
  readonly compactFolders?: boolean
  readonly filter?: string
  readonly filterIndex?: FileTreeIndex | null
  readonly includeIgnoredInFilter?: boolean
  readonly git?: FileTreeGitState
}

export interface StickyAncestorsState {
  readonly rows: readonly TreeEntryRow[]
  /** Vertical push-up offset in pixels (0..rowHeight) so the bottom sticky header clears the next group. */
  readonly pushUpPx: number
}

export type TreeNavigationKey =
  | 'ArrowUp'
  | 'ArrowDown'
  | 'ArrowLeft'
  | 'ArrowRight'
  | 'Home'
  | 'End'

export interface TreeNavigationAction {
  readonly focus?: string
  readonly expand?: string
  readonly collapse?: string
}

function blocksCompaction(path: string, draft: TreeDraft | undefined): boolean {
  if (!draft) return false
  if (draft.mode === 'create') return draft.parent === path
  return draft.path === path
}

function isIgnoredPath(
  path: string,
  ancestors: readonly string[],
  git: FileTreeGitState | undefined,
): boolean {
  if (!git) return false
  if (git.statusByPath.get(path) === 'ignored' || git.ignoredDirectories.has(path)) return true
  for (const anc of ancestors) {
    if (git.ignoredDirectories.has(anc)) return true
  }
  return false
}

function compactDirectoryChain(
  index: FileTreeIndex,
  expanded: ReadonlySet<string>,
  startName: string,
  startPath: string,
  draft: TreeDraft | undefined,
  compact: boolean,
): { readonly segments: FolderSegment[]; readonly path: string; readonly open: boolean } {
  const segments: FolderSegment[] = [{ name: startName, path: startPath }]
  let currentPath = startPath
  let currentOpen = expanded.has(currentPath)
  if (!compact) return { segments, path: currentPath, open: currentOpen }

  while (currentOpen && !blocksCompaction(currentPath, draft)) {
    const loadState = index.getDirectoryLoadState(currentPath)
    if (loadState.status !== 'loaded') break
    const children = index.getChildren(currentPath)
    const only = children.length === 1 ? children[0] : undefined
    if (!only || only.kind !== 'directory') break
    const nextPath = joinPath(currentPath, only.name)
    if (draft?.mode === 'rename' && draft.path === nextPath) break
    segments.push({ name: only.name, path: nextPath })
    currentPath = nextPath
    currentOpen = expanded.has(currentPath)
  }
  return { segments, path: currentPath, open: currentOpen }
}

function childrenForFilter(
  index: FileTreeIndex,
  filterIndex: FileTreeIndex | null | undefined,
  dir: string,
) {
  const primary = index.getChildren(dir)
  if (!filterIndex || index.isDirectoryConfirmedLoaded(dir)) return primary
  const extra = filterIndex.getChildren(dir)
  if (primary.length === 0) return extra
  const seen = new Set(extra.map((entry) => entry.name))
  const merged = extra.slice()
  for (const entry of primary) {
    if (entry.kind === 'directory' && !seen.has(entry.name)) merged.push(entry)
  }
  if (merged.length === extra.length) return extra
  merged.sort(compareDirEntries)
  return merged
}

function computeFilterSets(
  index: FileTreeIndex,
  needle: string,
  git: FileTreeGitState | undefined,
  includeIgnored: boolean,
  filterIndex?: FileTreeIndex | null,
): { readonly matched: Set<string>; readonly contextDirs: Set<string> } {
  const matched = new Set<string>()
  const contextDirs = new Set<string>()
  const ignoredDirs = !includeIgnored ? git?.ignoredDirectories : undefined

  const recordMatch = (path: string): void => {
    matched.add(path)
    for (const anc of ancestorsOf(path)) contextDirs.add(anc)
  }

  const walk = (dir: string): void => {
    for (const entry of childrenForFilter(index, filterIndex, dir)) {
      const path = joinPath(dir, entry.name)
      if (ignoredDirs?.has(path)) continue
      if (
        path.toLocaleLowerCase().includes(needle) ||
        entry.name.toLocaleLowerCase().includes(needle)
      ) {
        recordMatch(path)
      }
      if (entry.kind === 'directory') walk(path)
    }
  }
  walk('')
  return { matched, contextDirs }
}

/** True when `row` or any segment of a compacted directory row is in `selected`. */
export function isTreeRowSelected(row: TreeEntryRow, selected: ReadonlySet<string>): boolean {
  if (selected.has(row.path)) return true
  if (!row.segments || row.segments.length <= 1) return false
  return row.segments.some((seg) => selected.has(seg.path))
}

/** True when `focusedPath` matches `row.path` or any segment of a compacted directory row. */
export function isTreeRowFocused(row: TreeEntryRow, focusedPath: string | undefined): boolean {
  if (focusedPath === undefined) return false
  if (focusedPath === row.path) return true
  if (!row.segments || row.segments.length <= 1) return false
  return row.segments.some((seg) => seg.path === focusedPath)
}

/** Computes the O(1) selection pill edge for one rendered row index. */
export function computeRowSelectionEdge(
  rows: readonly TreeRow[],
  index: number,
  selected: ReadonlySet<string>,
): SelectionPillEdge | undefined {
  const row = rows[index]
  if (!row || row.type !== 'entry' || !isTreeRowSelected(row, selected)) return undefined
  const prev = rows[index - 1]
  const next = rows[index + 1]
  const prevSelected = prev?.type === 'entry' && isTreeRowSelected(prev, selected)
  const nextSelected = next?.type === 'entry' && isTreeRowSelected(next, selected)
  if (prevSelected && nextSelected) return 'middle'
  if (prevSelected) return 'end'
  if (nextSelected) return 'start'
  return 'single'
}

function visibleExpandedDirectories(expanded: ReadonlySet<string>): ReadonlySet<string> {
  const visible = new Set<string>([''])
  for (const dir of expanded) {
    const normalized = normalizeTreePath(dir)
    if (!normalized) continue
    if (ancestorsOf(normalized).every((anc) => expanded.has(anc))) {
      visible.add(normalized)
    }
  }
  return visible
}

function buildTreeProjection(
  index: FileTreeIndex,
  expanded: ReadonlySet<string>,
  draft: TreeDraft | undefined,
  options: VisibleTreeOptions | undefined,
  filterIndex: FileTreeIndex | null | undefined,
  recoveryError?: string,
): TreeProjection {
  const compact = options?.compactFolders ?? true
  const rawFilter = options?.filter?.trim() ?? ''
  const needle = rawFilter.toLocaleLowerCase()
  const git = options?.git
  const filterSets = needle
    ? computeFilterSets(index, needle, git, options?.includeIgnoredInFilter ?? false, filterIndex)
    : null

  const rows: TreeRow[] = []
  const entries: TreeEntryRow[] = []
  const rowIndexByPath = new Map<string, number>()
  const entryIndexByPath = new Map<string, number>()
  let firstEntryRowIndex = -1
  let draftRowIndex = -1
  let editingRowIndex = -1

  if (recoveryError) {
    rows.push({
      type: 'error',
      key: '\0indexed-resync',
      directory: '',
      depth: 0,
      ancestorPaths: [],
      message: recoveryError,
      retryable: true,
    })
  }

  const pushEntry = (row: TreeEntryRow): void => {
    const rowIndex = rows.length
    const entryIndex = entries.length
    if (firstEntryRowIndex === -1) firstEntryRowIndex = rowIndex
    if (row.editing) editingRowIndex = rowIndex
    rows.push(row)
    entries.push(row)
    rowIndexByPath.set(row.path, rowIndex)
    entryIndexByPath.set(row.path, entryIndex)
    if (!row.segments || row.segments.length <= 1) return
    for (const seg of row.segments) {
      rowIndexByPath.set(seg.path, rowIndex)
      entryIndexByPath.set(seg.path, entryIndex)
    }
  }

  const appendDir = (dir: string, depth: number, ancestors: readonly string[]): void => {
    if (!filterSets && draft?.mode === 'create' && draft.parent === dir) {
      draftRowIndex = rows.length
      rows.push({
        type: 'draft',
        key: '\0draft',
        parent: dir,
        kind: draft.kind,
        depth,
        ancestorPaths: ancestors,
      })
    }

    const loadState = index.getDirectoryLoadState(dir)
    if (!filterSets && loadState.status === 'loading') {
      rows.push({
        type: 'loading',
        key: `\0loading:${dir}`,
        directory: dir,
        depth,
        ancestorPaths: ancestors,
        message: 'Loading…',
      })
      return
    }
    if (!filterSets && loadState.status === 'error') {
      rows.push({
        type: 'error',
        key: `\0error:${dir}`,
        directory: dir,
        depth,
        ancestorPaths: ancestors,
        message: loadState.message,
        retryable: loadState.retryable,
      })
      return
    }

    const children = filterSets
      ? childrenForFilter(index, filterIndex, dir)
      : index.getChildren(dir)
    for (const entry of children) {
      const startPath = joinPath(dir, entry.name)
      if (
        filterSets &&
        !filterSets.matched.has(startPath) &&
        !filterSets.contextDirs.has(startPath)
      ) {
        continue
      }

      if (entry.kind !== 'directory') {
        const ignored = isIgnoredPath(startPath, ancestors, git)
        pushEntry({
          type: 'entry',
          key: startPath,
          path: startPath,
          name: entry.name,
          kind: 'file',
          depth,
          expanded: false,
          loading: false,
          editing: draft?.mode === 'rename' && draft.path === startPath,
          ancestorPaths: ancestors,
          gitStatus: git?.statusByPath.get(startPath),
          ignored,
        })
        continue
      }

      const chain = filterSets
        ? { segments: [{ name: entry.name, path: startPath }], path: startPath, open: true }
        : compactDirectoryChain(index, expanded, entry.name, startPath, draft, compact)
      const ignored = isIgnoredPath(chain.path, ancestors, git)
      const dirState = index.getDirectoryLoadState(chain.path)

      pushEntry({
        type: 'entry',
        key: startPath,
        path: chain.path,
        name: chain.segments.map((seg) => seg.name).join('/'),
        kind: 'directory',
        depth,
        expanded: chain.open,
        loading: chain.open && dirState.status === 'loading',
        editing: draft?.mode === 'rename' && draft.path === chain.path,
        ancestorPaths: ancestors,
        segments: chain.segments.length > 1 ? chain.segments : undefined,
        contextOnly: filterSets ? !filterSets.matched.has(chain.path) : undefined,
        gitStatus: git?.statusByPath.get(chain.path),
        hasChangedDescendant: git?.directoriesWithChanges.has(chain.path),
        ignored,
      })

      if (chain.open) {
        appendDir(chain.path, depth + 1, ancestors.concat([chain.path]))
      }
    }
  }

  appendDir('', 0, [])
  return {
    rows,
    entries,
    firstEntryRowIndex,
    draftRowIndex,
    editingRowIndex,
    rowIndexByPath,
    entryIndexByPath,
  }
}

/** Projects the tree index, expansion set, filter, draft, and git state into a cached structural projection. */
export function computeTreeProjection(
  index: FileTreeIndex,
  expanded: ReadonlySet<string>,
  draft?: TreeDraft,
  options?: VisibleTreeOptions,
  recoveryError?: string,
): TreeProjection {
  const filterIndex = options?.filterIndex
    ? index.applyPendingOptimistic(options.filterIndex)
    : null
  return buildTreeProjection(index, expanded, draft, options, filterIndex, recoveryError)
}

/** Projects the tree index, expansion set, filter, draft, and git state into flat virtualizable structural rows. */
export function computeVisibleRows(
  index: FileTreeIndex,
  expanded: ReadonlySet<string>,
  draft?: TreeDraft,
  options?: VisibleTreeOptions,
): TreeRow[] {
  return computeTreeProjection(index, expanded, draft, options).rows as TreeRow[]
}

/**
 * Computes pinned ancestor headers above the scrolled viewport plus the smooth push-up offset
 * (0..rowHeight) as the next sibling section enters the sticky boundary, in O(maxCount) Map lookups.
 */
export function computeStickyAncestors(
  projection: TreeProjection,
  scrollTop: number,
  rowHeight: number,
  maxCount = 3,
): StickyAncestorsState {
  const { rows, rowIndexByPath } = projection
  if (scrollTop <= 0 || rowHeight <= 0 || rows.length === 0) {
    return { rows: [], pushUpPx: 0 }
  }
  const firstIndex = Math.floor(scrollTop / rowHeight)
  if (firstIndex <= 0 || firstIndex >= rows.length) {
    return { rows: [], pushUpPx: 0 }
  }

  const first = rows[firstIndex]
  if (!first || first.ancestorPaths.length === 0) {
    return { rows: [], pushUpPx: 0 }
  }

  const needed = first.ancestorPaths.slice(-maxCount)
  const pinned: TreeEntryRow[] = []
  for (const anc of needed) {
    const idx = rowIndexByPath.get(anc)
    if (idx === undefined || idx >= firstIndex) continue
    const candidate = rows[idx]
    if (
      candidate?.type === 'entry' &&
      candidate.kind === 'directory' &&
      candidate.expanded &&
      candidate.path === anc
    ) {
      pinned.push(candidate)
    }
  }
  if (pinned.length === 0) return { rows: [], pushUpPx: 0 }

  // Compute push-up offset when the row directly beneath the sticky stack exits the bottom sticky folder.
  const bottomSticky = pinned.at(-1)
  if (!bottomSticky) return { rows: pinned, pushUpPx: 0 }
  const boundaryIndex = firstIndex + pinned.length
  const boundaryRow = rows[boundaryIndex]
  if (!boundaryRow || boundaryRow.ancestorPaths.includes(bottomSticky.path)) {
    return { rows: pinned, pushUpPx: 0 }
  }
  const boundaryTop = boundaryIndex * rowHeight - scrollTop
  const stickyBottom = pinned.length * rowHeight
  const pushUpPx =
    boundaryTop < stickyBottom ? Math.max(0, Math.min(rowHeight, stickyBottom - boundaryTop)) : 0
  return { rows: pinned, pushUpPx }
}

/** Standard tree keyboard navigation across entry rows in O(1) via `projection.entryIndexByPath`. */
export function navigateTree(
  projection: TreeProjection,
  current: string | undefined,
  key: TreeNavigationKey,
): TreeNavigationAction {
  const { entries, entryIndexByPath } = projection
  if (entries.length === 0) return {}
  if (key === 'Home') return { focus: entries[0]?.path }
  if (key === 'End') return { focus: entries.at(-1)?.path }
  const index = current !== undefined ? (entryIndexByPath.get(current) ?? -1) : -1
  const row = index >= 0 ? entries[index] : undefined
  if (!row) return { focus: entries[0]?.path }
  if (key === 'ArrowDown') return { focus: entries[Math.min(index + 1, entries.length - 1)]?.path }
  if (key === 'ArrowUp') return { focus: entries[Math.max(index - 1, 0)]?.path }
  if (key === 'ArrowRight') {
    if (row.kind !== 'directory') return {}
    if (!row.expanded) return { expand: row.path }
    const next = entries[index + 1]
    return next && next.depth > row.depth ? { focus: next.path } : {}
  }
  // A compact chain starts at an open folder even when its last segment is closed.
  const first = row.segments?.[0]?.path ?? row.path
  if (row.kind === 'directory') {
    if (first !== row.path) return { collapse: first, focus: first }
    if (row.expanded) return { collapse: first }
  }
  const parent = row.ancestorPaths.at(-1) ?? parentOf(first)
  return parent === '' ? {} : { focus: parent }
}

/** Visible paths between `from` and `to` inclusive for Shift-click selection in O(range). */
export function rangeBetween(projection: TreeProjection, from: string, to: string): string[] {
  const { entries, entryIndexByPath } = projection
  const a = entryIndexByPath.get(from)
  const b = entryIndexByPath.get(to)
  if (a === undefined || b === undefined) return [to]
  if (entries[a]?.path !== from || entries[b]?.path !== to) return [to]
  return entries.slice(Math.min(a, b), Math.max(a, b) + 1).map((row) => row.path)
}

/** Filters out paths nested inside another path in the same selection. */
export function topLevelPaths(paths: readonly string[]): string[] {
  const selected = new Set(paths)
  return Array.from(selected).filter(
    (path) =>
      !(path && selected.has('')) && !ancestorsOf(path).some((parent) => selected.has(parent)),
  )
}

/** True when every path can legally move into `directory`. */
export function canMoveInto(paths: readonly string[], directory: string): boolean {
  return (
    paths.length > 0 &&
    paths.every((path) => !isSameOrInside(directory, path) && parentOf(path) !== directory)
  )
}

/** Target parent directory for creating or uploading entries given the active selection. */
export function targetDirectory(path: string | undefined, kind: EntryKind | undefined): string {
  if (path === undefined) return ''
  return kind === 'directory' ? path : parentOf(path)
}

function mutationPathOperations(
  mutations: readonly TreeMutationItem[],
): LazyInvalidationOperation[] {
  return normalizeLazyOperations(
    mutations.flatMap((edit): LazyInvalidationOperation[] => {
      if (edit.kind === 'delete') return [{ kind: 'remove', path: edit.path }]
      if (edit.kind === 'move') return [{ kind: 'move', from: edit.from, to: edit.to }]
      return []
    }),
  )
}

function remapPaths(
  paths: Set<string>,
  rebase: (path: string) => string | undefined,
  expandMovedAncestors = false,
): Set<string> {
  // Every listing checks every path, so copy the set only once a path changes.
  let next: Set<string> | undefined
  let unchanged = 0
  for (const path of paths) {
    const mapped = rebase(path)
    if (!next && mapped === path) {
      unchanged += 1
      continue
    }
    next ??= new Set(Array.from(paths).slice(0, unchanged))
    if (mapped === undefined) continue
    next.add(mapped)
    if (!expandMovedAncestors || mapped === path) continue
    for (const ancestor of ancestorsOf(mapped)) next.add(ancestor)
  }
  return next ?? paths
}

function moveSources(edits: readonly TreeMutationItem[]): Set<string> {
  return new Set(edits.flatMap((edit) => (edit.kind === 'move' ? [edit.from] : [])))
}

function containsPath(roots: ReadonlySet<string>, path: string): boolean {
  for (let ancestor = path; ancestor; ancestor = parentOf(ancestor)) {
    if (roots.has(ancestor)) return true
  }
  return false
}

function rollbackPathOperations(edits: readonly TreeMutationItem[]): LazyInvalidationOperation[] {
  const moves = mutationPathOperations(edits).filter((op) => op.kind === 'move')
  moves.reverse()
  const operations = moves.map(({ from, to }): LazyInvalidationOperation => ({
    kind: 'move',
    from: to,
    to: from,
  }))
  for (const edit of edits) {
    if (edit.kind === 'create') operations.push({ kind: 'remove', path: edit.path })
  }
  return operations
}

export interface FileTreeModelOptions {
  readonly preparedInput?: PreparedFileTreeInput
  readonly paths?: readonly RawTreeEntry[]
  readonly snapshot?: IndexedTreeSnapshot
  readonly initialExpanded?: readonly string[]
  readonly compactFolders?: boolean
  readonly git?: FileTreeGitState
}

interface TreeModelSource {
  readonly adapter: FileTreeSourceAdapter
  readonly workspaceId: string | undefined
  indexedRecovery?: { readonly revision: number; readonly error?: string }
  indexedRequest?: Promise<void>
}

export interface FileTreeStateSnapshot {
  readonly projection: TreeProjection
  readonly rows: readonly TreeRow[]
  readonly hasSource: boolean
  readonly revision: number
  readonly expanded: ReadonlySet<string>
  readonly selected: ReadonlySet<string>
  readonly focusedPath: string | undefined
  readonly filter: string
  readonly draft: TreeDraft | undefined
  /** Changes on each opening, including replacement at the same path. */
  readonly draftId: number
  readonly focusModality: 'pointer' | 'keyboard'
  readonly compactFolders: boolean
}

/**
 * Reactive, framework-neutral tree state engine implementing `Subscribable<FileTreeStateSnapshot>`.
 * Supports O(1) remount from `PreparedFileTreeInput`, indexed patches, optimistic mutations,
 * lazy loading states, multi-select, inline filter, and O(1) keyboard navigation/focus updates.
 */
export class FileTreeModel implements Subscribable<FileTreeStateSnapshot> {
  readonly index: FileTreeIndex
  private expanded: Set<string>
  private source: TreeModelSource | undefined
  private selected: Set<string>
  private selectionAnchor: string | undefined
  private focusedPath: string | undefined
  private filter = ''
  private filterIndex: FileTreeIndex | null = null
  private overlaidFilterCache: {
    readonly base: FileTreeIndex
    readonly version: number
    readonly index: FileTreeIndex
  } | null = null
  private draft: TreeDraft | undefined
  private draftId = 0
  private git: FileTreeGitState | undefined
  private compactFolders: boolean
  private focusModality: 'pointer' | 'keyboard' = 'pointer'
  private listeners = new Set<() => void>()
  private projection: TreeProjection | null = null
  private snapshot: FileTreeStateSnapshot | null = null

  constructor(options?: FileTreeModelOptions) {
    if (options?.preparedInput) {
      this.index = new FileTreeIndex(options.preparedInput)
    } else if (options?.snapshot) {
      this.index = FileTreeIndex.fromSnapshot(options.snapshot)
    } else if (options?.paths) {
      this.index = new FileTreeIndex(prepareFileTreeInput(options.paths))
    } else {
      this.index = new FileTreeIndex()
    }
    this.expanded = new Set(options?.initialExpanded ?? [])
    this.selected = new Set()
    this.compactFolders = options?.compactFolders ?? true
    this.git = options?.git
  }

  connectSource(adapter: FileTreeSourceAdapter): void {
    if (this.source && this.isSource(adapter)) return
    const previous = this.source
    this.source = { adapter, workspaceId: adapter.workspaceId }
    if (!previous) {
      this.emit()
      return
    }
    this.index.reset()
    this.expanded = new Set()
    this.selected = new Set()
    this.selectionAnchor = undefined
    this.focusedPath = undefined
    this.focusModality = 'pointer'
    this.filter = ''
    this.setFilterIndex(null)
    this.draft = undefined
    this.git = undefined
    this.emit()
  }

  isSource(adapter: FileTreeSourceAdapter | undefined): boolean {
    return this.source?.adapter === adapter && this.source?.workspaceId === adapter?.workspaceId
  }

  requestIndexedResync(
    adapter: FileTreeSourceAdapter,
    revision = this.index.revision,
  ): Promise<void> {
    const source = this.source
    const indexed = adapter.indexed
    if (!source || !this.isSource(adapter) || !indexed) return Promise.resolve()
    source.indexedRecovery = {
      revision: Math.max(revision, source.indexedRecovery?.revision ?? this.index.revision),
      error: source.indexedRecovery?.error,
    }
    if (source.indexedRequest) return source.indexedRequest
    const request = Promise.withResolvers<void>()
    source.indexedRequest = request.promise
    this.performIndexedResync(source, indexed).then(request.resolve, request.reject)
    return request.promise
  }

  private async performIndexedResync(
    source: TreeModelSource,
    indexed: NonNullable<FileTreeSourceAdapter['indexed']>,
  ): Promise<void> {
    let snapshot: IndexedTreeSnapshot | undefined
    let message = 'The file list is out of date. Retry to refresh it.'
    try {
      const previous = indexed.snapshot.getSnapshot()
      await indexed.requestResync()
      if (this.source !== source || !source.indexedRecovery) return
      const published = indexed.snapshot.getSnapshot()
      if (published !== previous) snapshot = published
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    } finally {
      source.indexedRequest = undefined
    }
    const recovery = source.indexedRecovery
    if (this.source !== source || !recovery) return
    if (snapshot && this.replaceSnapshot(snapshot)) return
    if (message === recovery.error) return
    source.indexedRecovery = { ...recovery, error: message }
    this.emit()
  }

  private setFilterIndex(next: FileTreeIndex | null): void {
    this.filterIndex = next
    this.overlaidFilterCache = null
  }

  private activeFilterIndex(): FileTreeIndex | null {
    const base = this.filterIndex
    if (!base) {
      this.overlaidFilterCache = null
      return null
    }
    const version = this.index.optimisticVersion
    const cached = this.overlaidFilterCache
    if (cached && cached.base === base && cached.version === version) return cached.index
    const index = this.index.applyPendingOptimistic(base)
    this.overlaidFilterCache = { base, version, index }
    return index
  }

  getSnapshot = (): FileTreeStateSnapshot => {
    if (this.snapshot) return this.snapshot
    this.projection ??= buildTreeProjection(
      this.index,
      this.expanded,
      this.draft,
      {
        compactFolders: this.compactFolders,
        filter: this.filter,
        git: this.git,
      },
      this.activeFilterIndex(),
      this.source?.indexedRecovery?.error,
    )
    this.snapshot = {
      projection: this.projection,
      rows: this.projection.rows,
      hasSource: this.source !== undefined,
      revision: this.index.revision,
      expanded: this.expanded,
      selected: this.selected,
      focusedPath: this.focusedPath,
      filter: this.filter,
      draft: this.draft,
      draftId: this.draftId,
      focusModality: this.focusModality,
      compactFolders: this.compactFolders,
    }
    return this.snapshot
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(structural = true): void {
    if (structural) this.projection = null
    this.snapshot = null
    for (const listener of this.listeners) listener()
  }

  setExpanded(path: string, open: boolean): void {
    const has = this.expanded.has(path)
    if (has === open) return
    this.expanded = new Set(this.expanded)
    if (open) {
      this.expanded.add(path)
      for (const anc of ancestorsOf(path)) this.expanded.add(anc)
    } else {
      this.expanded.delete(path)
      if (this.focusedPath && isInside(this.focusedPath, path)) {
        this.focusedPath = path
      }
    }
    this.emit()
  }

  toggleExpanded(path: string): boolean {
    const next = !this.expanded.has(path)
    this.setExpanded(path, next)
    return next
  }

  expandAllAncestors(path: string): void {
    const next = new Set(this.expanded)
    let changed = false
    for (const anc of ancestorsOf(path)) {
      if (!next.has(anc)) {
        next.add(anc)
        changed = true
      }
    }
    if (!changed) return
    this.expanded = next
    this.emit()
  }

  select(
    path: string,
    mode: 'replace' | 'toggle' | 'range' = 'replace',
    modality: 'pointer' | 'keyboard' = 'pointer',
  ): void {
    this.focusModality = modality
    this.focusedPath = path
    if (mode === 'replace') {
      this.selected = new Set([path])
      this.selectionAnchor = path
    } else if (mode === 'toggle') {
      const next = new Set(this.selected)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      this.selected = next
      this.selectionAnchor = path
    } else {
      const anchor = this.selectionAnchor ?? path
      const projection = this.getSnapshot().projection
      this.selected = new Set(rangeBetween(projection, anchor, path))
    }
    this.emit(false)
  }

  setFocusedPath(path: string | undefined, modality: 'pointer' | 'keyboard' = 'keyboard'): void {
    if (this.focusedPath === path && this.focusModality === modality) return
    this.focusedPath = path
    this.focusModality = modality
    this.emit(false)
  }

  setFilter(next: string): void {
    if (this.filter === next) return
    this.filter = next
    if (next.trim().length === 0) this.setFilterIndex(null)
    this.emit()
  }

  /** Supplies an auxiliary full-workspace path list used while filtering lazy trees. */
  setFilterPaths(paths: readonly string[] | undefined): void {
    const nextIndex = paths ? new FileTreeIndex(prepareFileTreeInput(paths)) : null
    if (nextIndex === null && this.filterIndex === null) return
    this.setFilterIndex(nextIndex)
    if (this.filter.trim().length > 0) this.emit()
  }

  /** Resolves an entry's kind from the primary index or active lazy filter index. */
  getEntryKind(path: string): EntryKind | undefined {
    const filterIndex = this.activeFilterIndex()
    if (filterIndex && !this.index.isDirectoryConfirmedLoaded(parentOf(path))) {
      const filtered = filterIndex.getKind(path)
      if (filtered) return filtered
      return this.index.getKind(path) === 'directory' ? 'directory' : undefined
    }
    return this.index.getKind(path) ?? filterIndex?.getKind(path)
  }

  /** Edit the open name without expanding folders or invalidating the row projection. */
  setDraftText(text: string): void {
    if (!this.draft || this.draft.text === text) return
    this.draft = { ...this.draft, text }
    this.emit(false)
  }

  /** Open a new name field, or discard the current one. */
  setDraft(draft: TreeDraft | undefined): void {
    if (draft) this.draftId += 1
    this.draft = draft
    if (draft?.mode === 'create' && draft.parent) {
      const next = new Set(this.expanded)
      next.add(draft.parent)
      for (const anc of ancestorsOf(draft.parent)) next.add(anc)
      this.expanded = next
    }
    this.emit()
  }

  setGitState(git: FileTreeGitState | undefined): void {
    if (this.git === git) return
    this.git = git
    this.emit()
  }

  setCompactFolders(compact: boolean): void {
    if (this.compactFolders === compact) return
    this.compactFolders = compact
    this.emit()
  }

  collapseAll(): void {
    if (this.expanded.size === 0) return
    this.expanded = new Set()
    if (this.focusedPath) {
      const top = ancestorsOf(this.focusedPath)[0]
      if (top) this.focusedPath = top
    }
    this.emit()
  }

  clearSelection(): void {
    if (this.selected.size === 0) return
    this.selected = new Set()
    this.selectionAnchor = undefined
    this.emit(false)
  }

  setSelectedPaths(
    paths: readonly string[],
    options?: { readonly focusedPath?: string; readonly modality?: 'pointer' | 'keyboard' },
  ): void {
    const next = new Set(paths)
    const identical = setsEqual(next, this.selected)
    const nextFocused = options?.focusedPath ?? this.focusedPath
    const nextModality = options?.modality ?? this.focusModality
    if (identical && nextFocused === this.focusedPath && nextModality === this.focusModality) return
    this.selected = next
    this.selectionAnchor = paths.at(-1)
    this.focusedPath = nextFocused
    this.focusModality = nextModality
    this.emit(false)
  }

  selectAll(): void {
    const entries = this.getSnapshot().projection.entries
    const next = new Set<string>()
    for (const row of entries) {
      if (!row.contextOnly) next.add(row.path)
    }
    this.selected = next
    this.emit(false)
  }

  isExpanded(path: string): boolean {
    return this.expanded.has(path)
  }

  getExpandedPaths(): string[] {
    return Array.from(this.expanded)
  }

  getSelectedPaths(): string[] {
    return Array.from(this.selected)
  }

  private rebasePathState(
    rebase: (path: string) => string | undefined,
    expandMovedAncestors = false,
  ): void {
    this.expanded = remapPaths(this.expanded, rebase, expandMovedAncestors)
    this.selected = remapPaths(this.selected, rebase)
    if (this.selectionAnchor !== undefined) this.selectionAnchor = rebase(this.selectionAnchor)
    if (this.focusedPath !== undefined) this.focusedPath = rebase(this.focusedPath)
    const draft = this.draft
    if (!draft) return
    const path = draft.mode === 'rename' ? draft.path : draft.parent
    const mapped = rebase(path)
    if (mapped === undefined) this.draft = undefined
    else if (mapped !== path) {
      this.draft =
        draft.mode === 'rename' ? { ...draft, path: mapped } : { ...draft, parent: mapped }
    }
  }

  private hasPathStateTarget(path: string): boolean {
    return path === '' || Boolean(this.getEntryKind(path) ?? this.index.getConfirmedKind(path))
  }

  private missingFromListing(
    path: string,
    isListing: (state: DirectoryLoadState) => boolean,
  ): boolean {
    if (this.index.getConfirmedKind(path) || this.index.hasPath(path)) return false
    let child = path
    while (child) {
      const parent = parentOf(child)
      if (isListing(this.index.getDirectoryLoadState(parent))) {
        return (this.index.getKind(child) ?? this.index.getConfirmedKind(child)) !== 'directory'
      }
      child = parent
    }
    return false
  }

  /** An indexed source lists everything. A reset can leave a lazy folder with no current listing. */
  private isConfirmedMissing(path: string): boolean {
    if (this.source?.adapter.indexed) return !this.hasPathStateTarget(path)
    return this.missingFromListing(path, (state) => state.status === 'loaded')
  }

  private reconcilePathState(listings?: WeakSet<DirectoryLoadState>): void {
    const pendingMoves = this.index
      .getPendingOptimistic()
      .flatMap((entry) => entry.items.slice(entry.confirmedCount))
      .filter((item) => item.kind === 'move')
    const settle = createPathRebaser(mutationPathOperations(pendingMoves))
    this.rebasePathState((path) => {
      if (this.index.getConfirmedKind(path) || this.index.hasPath(path)) return path
      // Once a moving file is gone from its old folder, only its new folder can confirm absence.
      const target = settle(path) ?? path
      if (listings) {
        const missing = this.missingFromListing(target, (state) => listings.has(state))
        return missing ? undefined : path
      }
      return target !== path || this.hasPathStateTarget(path) ? path : undefined
    })
  }

  replacePreparedInput(prepared: PreparedFileTreeInput): void {
    this.index.replacePreparedInput(prepared)
    this.reconcilePathState()
    this.emit()
  }

  replaceSnapshot(snapshot: IndexedTreeSnapshot): boolean {
    const source = this.source
    if (snapshot.revision < (source?.indexedRecovery?.revision ?? 0)) return false
    if (!this.index.replaceSnapshot(snapshot, (items) => this.applyPathOperations(items)))
      return false
    if (source) source.indexedRecovery = undefined
    this.reconcilePathState()
    this.emit()
    return true
  }

  applyPatch(patch: IndexedTreePatch): PatchApplyResult {
    const result = this.index.applyPatch(patch)
    if (result.status !== 'applied' || patch.kind === 'reset') return result
    this.applyPathOperations(treeMutationItems(patch.kind === 'batch' ? patch.mutations : [patch]))
    this.reconcilePathState()
    this.emit()
    return result
  }

  private applyPathOperations(items: readonly TreeMutationItem[]): void {
    const operations = mutationPathOperations(items)
    if (operations.length > 0) this.rebasePathState(createPathRebaser(operations), true)
  }

  applyLazyInvalidation(
    event: LazyInvalidationEvent,
    filterPaths: readonly string[] | undefined,
  ): void {
    const operations = event.operations
    this.setFilterIndex(filterPaths ? FileTreeIndex.fromPaths(filterPaths) : null)
    if (operations.length > 0) this.rebasePathState(createPathRebaser(operations), true)
    this.index.applyLazyInvalidation(
      event,
      operations,
      event.reset ? visibleExpandedDirectories(this.expanded) : undefined,
    )
    this.emit()
  }

  beginOptimistic(edits: readonly OptimisticTreeMutation[]): TreeOperationId {
    const id = this.index.beginOptimistic(edits)
    this.emit()
    return id
  }

  finishOptimistic(
    id: TreeOperationId,
    edits: readonly OptimisticTreeMutation[],
    confirmedBySource: boolean,
  ): boolean {
    const local = confirmedBySource ? [] : edits
    const pending = this.index.finishOptimistic(id, local)
    if (!pending) return false
    const items = treeMutationItems(edits)
    const committedOperations = confirmedBySource ? [] : mutationPathOperations(items)
    const rejectedEdits = pending.items.slice(Math.max(items.length, pending.confirmedCount))
    const rollbacks = rollbackPathOperations(rejectedEdits)
    const unsettledSources = moveSources(pending.items.slice(pending.confirmedCount))
    if (committedOperations.length > 0 || rollbacks.length > 0 || unsettledSources.size > 0) {
      const confirmed = createPathRebaser(committedOperations)
      const restore = createPathRebaser(rollbacks)
      this.rebasePathState((path) => {
        const mapped = confirmed(path)
        if (mapped === undefined || this.hasPathStateTarget(mapped)) return mapped
        const restored = restore(mapped)
        if (restored === undefined) return undefined
        if (restored === mapped && !containsPath(unsettledSources, mapped)) return mapped
        return this.isConfirmedMissing(restored) ? undefined : restored
      }, true)
    }
    this.emit()
    return true
  }

  notifyIndexChange(): void {
    const listings = takeNewListings(this.index)
    if (listings) this.reconcilePathState(listings)
    this.emit()
  }
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const value of left) {
    if (!right.has(value)) return false
  }
  return true
}
