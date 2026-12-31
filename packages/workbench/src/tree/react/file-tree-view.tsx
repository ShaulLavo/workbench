import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from 'react'
import {
  dismissSoftKeyboardOnTouchActivation,
  resolveActivationFocus,
  type ActivationFocusDecision,
  type FileSystemAdapter,
  type Subscribable,
  type TreeEditOptions,
  type TreeDeleteTarget,
  type TreeEditResult,
  type OptimisticTreeMutation,
  type DirEntry,
} from '../../core/index'
import { useSubscribable } from '../../core/react/index'
import { useEnsureFileIconSprite } from '../../icons/sprite-manager'
import {
  ConfirmDialog,
  FilterField,
  PointContextMenu,
  type ContextMenuItem,
  type FilterFieldHandle,
} from '../../ui/index'
import {
  bindFileSystemAdapter,
  retryFileTreeSource,
  type BoundFileTreeAdapter,
} from '../adapter-bridge'
import {
  canMoveInto,
  computeRowSelectionEdge,
  FileTreeModel,
  isTreeRowFocused,
  isTreeRowSelected,
  navigateTree,
  targetDirectory,
  topLevelPaths,
  type TreeEntryRow,
  type TreeNavigationKey,
} from '../tree-model'
import {
  ancestorsOf,
  baseName,
  isSameOrInside,
  isTreePath,
  joinPath,
  normalizeTreePath,
  parentOf,
} from '../paths'
import { FileTreeDraftRow, FileTreeRow, FileTreeStatusRow } from './tree-row'
import { FileTreeViewport } from './tree-viewport'
import { visibleDragSources } from './utils'

const TREE_DRAG_MIME = 'application/x-wb-tree-paths'
const HOVER_OPEN_MS = 600
const TOUCH_DRAG_HOLD_MS = 400
const TOUCH_DRAG_TOLERANCE_PX = 10
const ALWAYS_WRITABLE: Subscribable<boolean> = {
  getSnapshot: () => true,
  subscribe: () => () => {},
}

const NO_SIBLINGS: ReadonlySet<string> = new Set()

type TreeMove = Extract<OptimisticTreeMutation, { readonly kind: 'move' }>['moves'][number]

type DeleteConfirmation =
  | { readonly kind: 'adapter'; readonly targets: readonly TreeDeleteTarget[] }
  | {
      readonly kind: 'local'
      readonly targets: readonly { readonly path: string; readonly entry: DirEntry }[]
    }

function deleteChanged(path: string): Error {
  return new Error(`${path} changed since it was selected for deletion`)
}

async function runTreeBatch({
  model,
  adapter,
  active,
  isWritable,
  edits,
  apply,
}: {
  readonly model: FileTreeModel
  readonly adapter: FileSystemAdapter | undefined
  readonly active: Set<AbortController>
  readonly isWritable: () => boolean
  readonly edits: readonly OptimisticTreeMutation[]
  readonly apply: (options: TreeEditOptions) => Promise<TreeEditResult> | TreeEditResult
}): Promise<TreeEditResult | undefined> {
  const controller = new AbortController()
  const checkWritable = (): void => {
    if (!isWritable()) controller.abort()
  }
  active.add(controller)
  const unsubscribeWritable = adapter?.writable.subscribe(checkWritable)
  const unsubscribeSource = model.subscribe(checkWritable)
  const operationId = model.beginOptimistic(edits)
  checkWritable()
  let result: TreeEditResult
  try {
    const applied = apply({ operationId, signal: controller.signal })
    result = 'then' in applied ? await applied : applied
  } catch (error) {
    result = { status: 'failed', count: 0, error }
  } finally {
    unsubscribeWritable?.()
    unsubscribeSource()
    active.delete(controller)
  }
  const committed = result.status === 'completed' ? edits : edits.slice(0, result.count)
  return model.finishOptimistic(operationId, committed, Boolean(adapter?.indexed ?? adapter?.lazy))
    ? result
    : undefined
}

export interface FileTreeViewHandle {
  focus(): void
  focusPath(path: string, options?: { readonly behavior?: 'auto' | 'smooth' }): boolean
  scrollToPath(
    path: string,
    options?: {
      readonly behavior?: 'auto' | 'smooth'
      readonly align?: 'auto' | 'start' | 'center' | 'end'
    },
  ): boolean
  openFilter(seed?: string): void
  closeFilter(): void
  clearFilter(): void
  startCreate(parent: string, kind: 'file' | 'directory'): void
  startRename(path: string): void
  collapseAll(): void
  getScrollElement(): HTMLDivElement | null
}

export type FileTreeKeyboardCommand = 'rename' | 'selectAll' | 'toggleMark' | 'delete'

export interface FileTreeViewProps {
  /** Optional external `FileTreeModel` (e.g. from a cached `PreparedFileTreeInput`). */
  readonly model?: FileTreeModel
  /** Optional `FileSystemAdapter` (lazy or indexed) to bind automatically. */
  readonly adapter?: FileSystemAdapter
  readonly ref?: Ref<FileTreeViewHandle>
  readonly label?: string
  readonly showFilter?: boolean
  readonly filterPlaceholder?: string
  readonly readOnly?: boolean
  readonly directDomUpdates?: boolean
  readonly rowHeight?: number
  readonly initialScrollTop?: number
  readonly onScrollTopChange?: (scrollTop: number) => void
  readonly activePath?: string | null
  readonly loadingPaths?: ReadonlySet<string>
  readonly renderRowDecoration?: (row: TreeEntryRow) => ReactNode
  readonly onRowElementChange?: (path: string, element: HTMLElement | null) => void
  readonly onOpenFile?: (path: string, focus: ActivationFocusDecision) => void
  readonly onSelectionChange?: (selectedPaths: readonly string[]) => void
  readonly onExpandChange?: (dirPath: string, expanded: boolean) => void
  readonly onRequestContextMenu?: (
    row: TreeEntryRow | null,
    anchor: { readonly x: number; readonly y: number } | HTMLElement,
  ) => void
  /** Receives the visible, top-level paths chosen for deletion. */
  readonly onRequestDelete?: (paths: readonly string[]) => void
  readonly onCreate?: (
    parent: string,
    kind: 'file' | 'directory',
    name: string,
  ) => void | Promise<void>
  readonly onRename?: (fromPath: string, toPath: string) => void | Promise<void>
  readonly onMove?: (
    moves: readonly { readonly from: string; readonly to: string }[],
  ) => void | Promise<void>
  readonly onExternalDrop?: (dirPath: string, dataTransfer: DataTransfer) => void
  readonly canDrag?: (paths: readonly string[]) => boolean
  readonly canDrop?: (sources: readonly string[], destinationDir: string) => boolean
  readonly onError?: (message: string, error: unknown) => void
  /** Built-in keyboard commands owned externally (e.g. by a consumer keymap). */
  readonly externalCommands?: ReadonlySet<FileTreeKeyboardCommand>
  readonly extraContextMenuItems?: (row: TreeEntryRow) => readonly ContextMenuItem[]
  readonly className?: string
  readonly style?: CSSProperties
}

function isNavKey(key: string): key is TreeNavigationKey {
  return (
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'ArrowLeft' ||
    key === 'ArrowRight' ||
    key === 'Home' ||
    key === 'End'
  )
}

function isFilterSeedKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) return false
  if (event.nativeEvent.isComposing || event.keyCode === 229) return false
  return event.key.length === 1 && event.key !== ' '
}

/**
 * Clean-room MIT virtualized file tree component supporting indexed 50k-path snapshots/patches,
 * lazy per-directory loading/retry, compact folder chains with per-segment drop targets, inline
 * type-to-filter, sticky ancestors, IME-safe create/rename, multi-select pills, keyboard nav,
 * drag-and-drop with edge auto-scroll, touch long-press drag, and per-activation touch focus.
 */
function findModelRowIndex(model: FileTreeModel, targetPath: string): number {
  return model.getSnapshot().projection.rowIndexByPath.get(targetPath) ?? -1
}

function lazyDirStatus(
  model: FileTreeModel,
  lazy: NonNullable<FileSystemAdapter['lazy']>,
  dir: string,
): 'idle' | 'loading' | 'loaded' | 'error' {
  const indexStatus = model.index.getDirectoryLoadState(dir).status
  if (indexStatus === 'error') return indexStatus
  const adapterStatus = lazy.getDirectoryState(dir).getSnapshot().status
  if (adapterStatus === 'idle' || adapterStatus === 'loading') return adapterStatus
  if (adapterStatus === 'error') return 'error'
  return indexStatus
}

function isInitialLazyDirPending(
  model: FileTreeModel,
  lazy: NonNullable<FileSystemAdapter['lazy']>,
  dir: string,
  expanded: ReadonlySet<string>,
): boolean {
  const chain = ancestorsOf(dir).concat([dir])
  for (let i = 0; i < chain.length; i += 1) {
    const segment = chain[i]
    if (!segment) continue
    if (!expanded.has(segment)) return false
    const parent = i === 0 ? '' : (chain[i - 1] ?? '')
    const parentStatus = lazyDirStatus(model, lazy, parent)
    if (parentStatus === 'error') return false
    if (parentStatus === 'idle' || parentStatus === 'loading') return true
    if (model.index.getConfirmedKind(segment) !== 'directory') return false
    const segStatus = lazyDirStatus(model, lazy, segment)
    if (segStatus === 'error') return false
    if (segStatus === 'idle' || segStatus === 'loading') return true
  }
  return false
}

function hasPendingInitialLazyLoads(
  model: FileTreeModel,
  lazy: NonNullable<FileSystemAdapter['lazy']>,
  initialExpanded: readonly string[],
  expanded: ReadonlySet<string>,
): boolean {
  const rootStatus = lazyDirStatus(model, lazy, '')
  if (rootStatus === 'idle' || rootStatus === 'loading') return true
  if (rootStatus === 'error') return false
  for (const rawDir of initialExpanded) {
    const dir = normalizeTreePath(rawDir)
    if (dir && isInitialLazyDirPending(model, lazy, dir, expanded)) return true
  }
  return false
}

function ensureRenameDirectory(
  model: FileTreeModel,
  bound: BoundFileTreeAdapter,
  dir: string,
): Promise<void> | undefined {
  if (model.index.getDirectoryLoadState(dir).status === 'loaded' && !bound.isDirectoryStale(dir)) {
    return undefined
  }
  return bound.ensureDirectoryLoaded(dir, { force: true }).then(() => {
    const load = model.index.getDirectoryLoadState(dir)
    if (load.status === 'error') throw new Error(load.message)
    if (load.status !== 'loaded' || bound.isDirectoryStale(dir)) {
      throw new Error('The folder changed before rename')
    }
  })
}

function startModelCreate(model: FileTreeModel, parent: string, kind: 'file' | 'directory'): void {
  if (!isTreePath(parent) || (parent !== '' && model.index.getKind(parent) !== 'directory')) return
  if (model.getSnapshot().filter) model.setFilter('')
  model.setDraft({ mode: 'create', kind, parent })
}

function startModelRename(model: FileTreeModel, path: string): void {
  if (!model.index.hasPath(path)) return
  if (model.getSnapshot().filter) model.setFilter('')
  model.expandAllAncestors(path)
  if (findModelRowIndex(model, path) < 0) return
  model.setDraft({ mode: 'rename', path })
}

export function FileTreeView(props: FileTreeViewProps) {
  const workspaceId = props.adapter?.workspaceId
  const [scope, setScope] = useState({
    adapter: props.adapter,
    model: props.model,
    workspaceId,
    generation: 0,
  })
  if (
    scope.adapter !== props.adapter ||
    scope.workspaceId !== workspaceId ||
    scope.model !== props.model
  ) {
    setScope({
      adapter: props.adapter,
      workspaceId,
      model: props.model,
      generation: scope.generation + 1,
    })
  }
  return <WorkspaceFileTreeView key={scope.generation} {...props} />
}

function WorkspaceFileTreeView({
  model: externalModel,
  adapter,
  ref,
  label = 'File explorer',
  showFilter = true,
  filterPlaceholder = 'Filter files…',
  readOnly = false,
  directDomUpdates,
  rowHeight,
  initialScrollTop,
  onScrollTopChange,
  activePath,
  loadingPaths,
  renderRowDecoration,
  onRowElementChange,
  onOpenFile,
  onSelectionChange,
  onExpandChange,
  onRequestContextMenu,
  onRequestDelete,
  onCreate,
  onRename,
  onMove,
  onExternalDrop,
  canDrag,
  canDrop,
  onError,
  externalCommands,
  extraContextMenuItems,
  className,
  style,
}: FileTreeViewProps) {
  const [internalModel] = useState(() => new FileTreeModel())
  const model = externalModel ?? internalModel
  const state = useSubscribable(model)
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  useEnsureFileIconSprite(rootEl?.ownerDocument ?? null, true)

  const boundRef = useRef<BoundFileTreeAdapter | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const filterRef = useRef<FilterFieldHandle | null>(null)
  const hoverOpenTimerRef = useRef<number | undefined>(undefined)
  const hoverOpenDirRef = useRef<string | undefined>(undefined)
  const draggingPathsRef = useRef<readonly string[]>([])
  const touchSuppressClickUntilRef = useRef(0)
  const touchDragRef = useRef<{
    timer: number | undefined
    pointerId: number
    startX: number
    startY: number
    element: HTMLElement
    active: boolean
    sources: readonly string[]
  } | null>(null)

  const [filterVisible, setFilterVisible] = useState(showFilter)
  const [dragOwner, setDragOwner] = useState<string | null>(null)
  const [touchDragging, setTouchDragging] = useState(false)
  const [touchDragY, setTouchDragY] = useState<number | null>(null)
  const [dropTarget, setDropTarget] = useState<{
    readonly directory: string
    readonly segmentPath?: string
  } | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    readonly open: boolean
    readonly x: number
    readonly y: number
    readonly row: TreeEntryRow | null
  }>({ open: false, x: 0, y: 0, row: null })
  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmation | null>(null)
  const [deleteError, setDeleteError] = useState<string | undefined>()
  const [deleting, setDeleting] = useState(false)
  const [pendingRename, setPendingRename] = useState<{
    readonly path: string
    readonly seq: number
  } | null>(null)
  const [focusRequest, setFocusRequest] = useState<{
    readonly canFocus?: () => boolean
    readonly path: string
    readonly seq: number
  } | null>(null)
  const [scrollRequest, setScrollRequest] = useState<{
    readonly seq: number
    readonly index: number
    readonly behavior: 'auto' | 'smooth'
    readonly align: 'auto' | 'start' | 'center' | 'end'
  }>({ seq: 0, index: -1, behavior: 'auto', align: 'auto' })
  const focusSeqRef = useRef(0)
  const readOnlyRef = useRef(readOnly)
  const activeBatches = useRef(new Set<AbortController>())
  const lastSelectedRef = useRef<ReadonlySet<string>>(state.selected)
  const [initialExpandedPaths] = useState<readonly string[]>(() => model.getExpandedPaths())

  useLayoutEffect(() => {
    readOnlyRef.current = readOnly
    if (readOnly) {
      for (const batch of activeBatches.current) batch.abort()
    }
  }, [readOnly])

  useEffect(() => {
    if (!onSelectionChange) return
    if (lastSelectedRef.current === state.selected) return
    lastSelectedRef.current = state.selected
    onSelectionChange(Array.from(state.selected))
  }, [onSelectionChange, state.selected])

  const adapterWritable = useSubscribable(adapter?.writable ?? ALWAYS_WRITABLE)
  const writable = !readOnly && adapterWritable && (adapter !== undefined || !state.hasSource)
  const canDelete =
    writable && (onRequestDelete !== undefined || !adapter || adapter.checkedDelete !== undefined)
  const workspaceId = adapter?.workspaceId

  function isCurrentlyWritable(): boolean {
    return (
      model.isSource(adapter) &&
      workspaceId === adapter?.workspaceId &&
      !readOnlyRef.current &&
      (adapter?.writable.getSnapshot() ?? true)
    )
  }

  function findRowIndexByPath(targetPath: string): number {
    return findModelRowIndex(model, targetPath)
  }

  function requestRowFocus(
    path: string,
    options?: {
      readonly canFocus?: () => boolean
      readonly behavior?: 'auto' | 'smooth'
      readonly align?: 'auto' | 'start' | 'center' | 'end'
    },
  ): void {
    focusSeqRef.current += 1
    const seq = focusSeqRef.current
    const idx = findRowIndexByPath(path)
    setScrollRequest({
      seq,
      index: idx,
      behavior: options?.behavior ?? 'auto',
      align: options?.align ?? 'auto',
    })
    setFocusRequest({ path, seq, canFocus: options?.canFocus })
  }

  function requestRowScroll(
    path: string,
    options?: {
      readonly behavior?: 'auto' | 'smooth'
      readonly align?: 'auto' | 'start' | 'center' | 'end'
    },
  ): boolean {
    const idx = findRowIndexByPath(path)
    if (idx < 0) return false
    focusSeqRef.current += 1
    setScrollRequest({
      seq: focusSeqRef.current,
      index: idx,
      behavior: options?.behavior ?? 'auto',
      align: options?.align ?? 'auto',
    })
    return true
  }

  const emitError = useEffectEvent((message: string, error: unknown) => {
    onError?.(message, error)
  })

  useEffect(() => {
    if (!pendingRename) return
    const bound = boundRef.current
    if (!adapter?.lazy || !bound) return
    let cancelled = false
    const { path, seq } = pendingRename
    const dirs = [''].concat(ancestorsOf(path))
    const runPendingRename = async (): Promise<void> => {
      for (const dir of dirs) {
        if (cancelled) return
        const loading = ensureRenameDirectory(model, bound, dir)
        if (loading) await loading
      }
      if (
        cancelled ||
        readOnlyRef.current ||
        !adapter.writable.getSnapshot() ||
        model.getSnapshot().draft !== undefined
      ) {
        return
      }
      if (model.index.hasPath(path)) startModelRename(model, path)
      setPendingRename((current) => (current?.seq === seq ? null : current))
    }
    void runPendingRename().catch((error: unknown) => {
      if (cancelled) return
      emitError(`Unable to rename ${baseName(path)}`, error)
      setPendingRename((current) => (current?.seq === seq ? null : current))
    })
    return () => {
      cancelled = true
    }
  }, [pendingRename, adapter, model])

  function beginCreate(parent: string, kind: 'file' | 'directory'): void {
    if (!writable) return
    setPendingRename(null)
    startModelCreate(model, parent, kind)
  }

  function beginRename(rawPath: string): void {
    if (!writable) return
    const path = normalizeTreePath(rawPath)
    if (!path) return
    if (adapter?.lazy) {
      setPendingRename((prev) => ({ path, seq: (prev?.seq ?? 0) + 1 }))
      return
    }
    if (model.index.hasPath(path)) {
      setPendingRename(null)
      startModelRename(model, path)
    }
  }

  useImperativeHandle(ref, () => ({
    focus() {
      const snap = model.getSnapshot()
      const target = snap.focusedPath ?? snap.projection.entries[0]?.path
      if (target) {
        model.setFocusedPath(target, 'keyboard')
        requestRowFocus(target)
        return
      }
      scrollerRef.current?.focus()
    },
    focusPath(path, options) {
      if (!model.index.hasPath(path)) return false
      model.expandAllAncestors(path)
      if (findRowIndexByPath(path) < 0) return false
      model.setFocusedPath(path, 'keyboard')
      requestRowFocus(path, options)
      return true
    },
    scrollToPath(path, options) {
      if (!model.index.hasPath(path)) return false
      model.expandAllAncestors(path)
      return requestRowScroll(path, options)
    },
    openFilter(seed) {
      setFilterVisible(true)
      if (seed !== undefined) model.setFilter(seed)
      queueMicrotask(() => filterRef.current?.focus())
    },
    closeFilter() {
      model.setFilter('')
      if (!showFilter) setFilterVisible(false)
    },
    clearFilter() {
      model.setFilter('')
    },
    startCreate(parent, kind) {
      if (!isCurrentlyWritable()) return
      setPendingRename(null)
      startModelCreate(model, parent, kind)
    },
    startRename(path) {
      if (!isCurrentlyWritable()) return
      const normalized = normalizeTreePath(path)
      if (!normalized) return
      if (adapter?.lazy) {
        setPendingRename((prev) => ({ path: normalized, seq: (prev?.seq ?? 0) + 1 }))
        return
      }
      if (model.index.hasPath(normalized)) {
        setPendingRename(null)
        startModelRename(model, normalized)
      }
    },
    collapseAll() {
      model.collapseAll()
    },
    getScrollElement() {
      return scrollerRef.current
    },
  }))

  function handleFocusHandled(seq: number): void {
    setFocusRequest((current) => (current && current.seq === seq ? null : current))
  }

  useLayoutEffect(() => {
    if (!adapter) return
    const bound = bindFileSystemAdapter(model, adapter)
    boundRef.current = bound
    return () => {
      boundRef.current = null
      queueMicrotask(bound.dispose)
    }
  }, [model, adapter])

  // Prevent native touch scroll/pan takeover while an active touch long-press drag is in progress.
  useEffect(() => {
    if (!touchDragging) return
    const preventTouchScroll = (event: TouchEvent): void => {
      if (event.cancelable) event.preventDefault()
    }
    window.addEventListener('touchmove', preventTouchScroll, { passive: false })
    return () => {
      window.removeEventListener('touchmove', preventTouchScroll)
    }
  }, [touchDragging])

  useEffect(() => {
    return () => {
      if (hoverOpenTimerRef.current !== undefined) window.clearTimeout(hoverOpenTimerRef.current)
      if (touchDragRef.current?.timer !== undefined) window.clearTimeout(touchDragRef.current.timer)
    }
  }, [])

  function clearHoverOpen(): void {
    if (hoverOpenTimerRef.current !== undefined) {
      window.clearTimeout(hoverOpenTimerRef.current)
      hoverOpenTimerRef.current = undefined
    }
    hoverOpenDirRef.current = undefined
  }

  function scheduleHoverOpen(dirPath: string): void {
    if (hoverOpenDirRef.current === dirPath) return
    clearHoverOpen()
    if (state.expanded.has(dirPath)) return
    hoverOpenDirRef.current = dirPath
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = undefined
      model.setExpanded(dirPath, true)
      void boundRef.current?.ensureDirectoryLoaded(dirPath)
    }, HOVER_OPEN_MS)
  }

  function toggleDirectory(dirPath: string): void {
    const opened = model.toggleExpanded(dirPath)
    onExpandChange?.(dirPath, opened)
    if (opened) void boundRef.current?.ensureDirectoryLoaded(dirPath)
  }

  function handleActivateRow(row: TreeEntryRow, event: MouseEvent<HTMLElement>): void {
    if (Date.now() < touchSuppressClickUntilRef.current) {
      touchSuppressClickUntilRef.current = 0
      return
    }
    if (event.shiftKey) {
      model.select(row.path, 'range', 'pointer')
      return
    }
    if (event.metaKey || event.ctrlKey) {
      model.select(row.path, 'toggle', 'pointer')
      return
    }
    model.select(row.path, 'replace', 'pointer')
    if (row.kind === 'directory') {
      toggleDirectory(row.path)
      return
    }
    const decision = resolveActivationFocus(event, 'auto')
    if (!decision.shouldFocusEditor) {
      dismissSoftKeyboardOnTouchActivation(decision, event.currentTarget)
    }
    onOpenFile?.(row.path, decision)
  }

  function handleSegmentClick(
    row: TreeEntryRow,
    segmentPath: string,
    _event: MouseEvent<HTMLButtonElement>,
  ): void {
    model.select(segmentPath, 'replace', 'pointer')
    if (segmentPath === row.path) {
      toggleDirectory(row.path)
    }
  }

  function finishEdits(
    operationId: TreeEditOptions['operationId'],
    edits: readonly OptimisticTreeMutation[],
  ): boolean {
    return model.finishOptimistic(operationId, edits, Boolean(adapter?.indexed ?? adapter?.lazy))
  }

  async function commitCreate(
    parent: string,
    kind: 'file' | 'directory',
    name: string,
  ): Promise<void> {
    model.setDraft(undefined)
    if (!isCurrentlyWritable()) return
    if (onCreate) {
      try {
        await onCreate(parent, kind, name)
      } catch (error) {
        onError?.(`Unable to create ${name}`, error)
      }
      return
    }
    const fullPath = joinPath(parent, name)
    const edit = {
      kind: 'create',
      path: fullPath,
      entryKind: kind,
    } satisfies OptimisticTreeMutation
    const operationId = model.beginOptimistic([edit])
    model.select(fullPath, 'replace', 'keyboard')
    requestRowFocus(fullPath)
    try {
      if (kind === 'directory') await adapter?.createDirectory(fullPath, { operationId })
      if (kind === 'file') await adapter?.createFile(fullPath, '', { operationId })
      if (adapter?.lazy && boundRef.current?.isDirectoryStale(parent)) {
        await boundRef.current.ensureDirectoryLoaded(parent)
      }
      finishEdits(operationId, [edit])
    } catch (error) {
      if (finishEdits(operationId, [])) onError?.(`Unable to create ${name}`, error)
    }
  }

  function runBatch(
    edits: readonly OptimisticTreeMutation[],
    apply: (options: TreeEditOptions) => Promise<TreeEditResult> | TreeEditResult,
  ): Promise<TreeEditResult | undefined> {
    return runTreeBatch({
      model,
      adapter,
      active: activeBatches.current,
      isWritable: isCurrentlyWritable,
      edits,
      apply,
    })
  }

  function moveEntries(
    moves: readonly TreeMove[],
    edits: readonly OptimisticTreeMutation[],
  ): Promise<TreeEditResult | undefined> {
    return runBatch(edits, (options) => adapter?.move(moves, options) ?? { status: 'completed' })
  }

  async function commitRename(fromPath: string, nextName: string): Promise<void> {
    const toPath = joinPath(parentOf(fromPath), nextName)
    model.setDraft(undefined)
    if (!isCurrentlyWritable() || toPath === fromPath) {
      requestRowFocus(fromPath)
      return
    }
    if (onRename) {
      const scroller = scrollerRef.current
      const previousFocus = scroller?.ownerDocument.activeElement
      const previousPath = model.getSnapshot().focusedPath
      let target = toPath
      try {
        await onRename(fromPath, toPath)
      } catch (error) {
        target = fromPath
        onError?.(`Unable to rename ${baseName(fromPath)}`, error)
      }
      // The host may acknowledge before publishing the row. Recheck at focus time too:
      // moving focus blurs and submits a newer edit.
      const canFocus = () => {
        const { draft, focusedPath } = model.getSnapshot()
        if (draft || !scroller) return false
        const { activeElement, body } = scroller.ownerDocument
        if (activeElement?.matches('[data-wb-tree-row]') && scroller.contains(activeElement))
          return activeElement.getAttribute('data-path') === fromPath
        if (activeElement !== body && activeElement !== previousFocus) return false
        // Moving a folder also rebases its focused descendant.
        return !focusedPath || focusedPath === previousPath || isSameOrInside(focusedPath, target)
      }
      if (canFocus()) requestRowFocus(target, { canFocus })
      return
    }
    const entryKind = model.index.getKind(fromPath)
    if (!entryKind) return
    const edit = {
      kind: 'move',
      moves: [{ from: fromPath, to: toPath, entryKind }],
    } satisfies OptimisticTreeMutation
    model.select(fromPath, 'replace', 'keyboard')
    const outcome = await moveEntries(edit.moves, [edit])
    if (!outcome) return
    if (outcome.status === 'completed') {
      if (model.getSnapshot().focusedPath === toPath) requestRowFocus(toPath)
      return
    }
    if (model.getSnapshot().focusedPath === fromPath) requestRowFocus(fromPath)
    if (outcome.status === 'failed')
      onError?.(`Unable to rename ${baseName(fromPath)}`, outcome.error)
  }

  async function ensureMoveDestinationReady(directory: string): Promise<boolean> {
    const bound = boundRef.current
    if (!adapter?.lazy || !bound) return true
    if (
      model.index.getDirectoryLoadState(directory).status !== 'loaded' ||
      bound.isDirectoryStale(directory)
    ) {
      await bound.ensureDirectoryLoaded(directory)
    }
    if (!isCurrentlyWritable()) return false
    const state = model.index.getDirectoryLoadState(directory)
    if (state.status === 'loaded' && !bound.isDirectoryStale(directory)) return true
    const message =
      state.status === 'error' ? state.message : 'Destination folder changed before move'
    onError?.('Unable to move selected items', new Error(message))
    return false
  }

  function resolveMoves(sources: readonly string[], directory: string): TreeMove[] | undefined {
    const moves: TreeMove[] = []
    const destinations = new Set<string>()
    for (const from of sources) {
      const entryKind = model.getEntryKind(from)
      if (!entryKind || !isTreePath(from)) {
        onError?.('Unable to move selected items', new Error(`Unknown source: ${from}`))
        return undefined
      }
      const to = joinPath(directory, baseName(from))
      if (destinations.has(to)) {
        onError?.(
          `Cannot move multiple items named ${baseName(to)} into the same folder`,
          new Error(`Duplicate destination: ${to}`),
        )
        return undefined
      }
      destinations.add(to)
      moves.push({ from, to, entryKind })
    }
    return moves
  }

  async function executeMove(sources: readonly string[], directory: string): Promise<void> {
    if (!isCurrentlyWritable() || !isTreePath(directory) || !canMoveInto(sources, directory)) return
    if (canDrop && !canDrop(sources, directory)) return
    if (!onMove && adapter?.lazy && !(await ensureMoveDestinationReady(directory))) return
    const moves = resolveMoves(sources, directory)
    if (!moves) return
    if (onMove) {
      if (directory) model.setExpanded(directory, true)
      try {
        await onMove(moves.map(({ from, to }) => ({ from, to })))
      } catch (error) {
        onError?.('Unable to move selected items', error)
      }
      return
    }
    const collision = moves.find((move) => model.index.hasPath(move.to))
    if (collision) {
      onError?.(
        `${baseName(collision.to)} already exists in destination`,
        new Error(`Destination already exists: ${collision.to}`),
      )
      return
    }
    const edits = moves.map((move): OptimisticTreeMutation => ({ kind: 'move', moves: [move] }))
    if (directory) model.setExpanded(directory, true)
    const outcome = await moveEntries(moves, edits)
    if (outcome?.status === 'failed') onError?.('Unable to move selected items', outcome.error)
  }

  function removeTargets(
    confirmation: DeleteConfirmation,
    options: TreeEditOptions,
  ): Promise<TreeEditResult> | TreeEditResult {
    if (confirmation.kind === 'adapter') {
      const checkedDelete = adapter?.checkedDelete
      if (!checkedDelete) throw new Error('Checked deletion is unavailable')
      return checkedDelete.remove(confirmation.targets, options)
    }
    const changed = confirmation.targets.findIndex(
      ({ path, entry }) => model.index.getConfirmedEntry(path) !== entry,
    )
    if (changed === -1) return { status: 'completed' }
    const path = confirmation.targets[changed]?.path ?? ''
    return { status: 'failed', count: changed, error: deleteChanged(path) }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || !isCurrentlyWritable() || deleting) return
    setDeleting(true)
    setDeleteError(undefined)
    const edits = deleteTarget.targets.map(({ path }): OptimisticTreeMutation => ({
      kind: 'delete',
      path,
    }))
    const outcome = await runBatch(edits, (options) => removeTargets(deleteTarget, options))
    setDeleting(false)
    if (outcome?.status !== 'failed') {
      setDeleteTarget(null)
      return
    }
    if (deleteTarget.kind === 'adapter') {
      setDeleteTarget({ kind: 'adapter', targets: deleteTarget.targets.slice(outcome.count) })
    } else {
      setDeleteTarget({ kind: 'local', targets: deleteTarget.targets.slice(outcome.count) })
    }
    const error = outcome.error
    setDeleteError(error instanceof Error ? error.message : 'Unable to delete selected items')
    onError?.('Unable to delete selected items', error)
  }

  async function captureDeleteTargets(paths: readonly string[]): Promise<DeleteConfirmation> {
    if (adapter) {
      const identities = await adapter.checkedDelete?.getIdentities(paths)
      const targets = paths.map((path) => {
        const identity = identities?.get(path)
        if (identity === undefined) throw new Error(`${path} is no longer available for deletion`)
        return { path, identity }
      })
      return { kind: 'adapter', targets }
    }
    const targets = paths.map((path) => {
      const entry = model.index.getConfirmedEntry(path)
      if (!entry) throw new Error(`${path} is no longer available for deletion`)
      return { path, entry }
    })
    return { kind: 'local', targets }
  }

  async function requestDeletePaths(
    focusedPath: string | undefined,
    fromMenu = false,
  ): Promise<void> {
    const current = model.getSnapshot()
    const visible = current.projection.rowIndexByPath
    const useSelection =
      current.selected.size > 0 &&
      (!fromMenu || (focusedPath !== undefined && current.selected.has(focusedPath)))
    const focused = focusedPath ? [focusedPath] : []
    const candidates = useSelection ? Array.from(current.selected) : focused
    const paths = topLevelPaths(candidates.filter((path) => visible.has(path)))
    if (paths.length === 0 || !canDelete || !model.isSource(adapter)) return
    if (onRequestDelete) {
      onRequestDelete(paths)
      return
    }
    try {
      const targets = await captureDeleteTargets(paths)
      if (!model.isSource(adapter) || workspaceId !== adapter?.workspaceId) return
      setDeleteError(undefined)
      setDeleteTarget(targets)
    } catch (error) {
      onError?.('Unable to prepare selected items for deletion', error)
    }
  }

  function openMenuFor(
    row: TreeEntryRow | null,
    anchor: { readonly x: number; readonly y: number } | HTMLElement,
  ): void {
    if (onRequestContextMenu) {
      onRequestContextMenu(row, anchor)
      return
    }
    if (!row) return
    const point =
      anchor instanceof HTMLElement
        ? (() => {
            const rect = anchor.getBoundingClientRect()
            return { x: rect.left + 24, y: rect.bottom }
          })()
        : anchor
    setContextMenu({ open: true, x: point.x, y: point.y, row })
  }

  function handleTreeKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.defaultPrevented) return
    if (state.draft) {
      const hasVisibleDraft =
        state.projection.draftRowIndex >= 0 || state.projection.editingRowIndex >= 0
      if (hasVisibleDraft) return
      model.setDraft(undefined)
    }
    const targetEl = event.target as HTMLElement | null
    if (targetEl?.closest('input, textarea, [data-wb-tree-status]')) return
    if (
      !externalCommands?.has('selectAll') &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === 'a'
    ) {
      event.preventDefault()
      model.selectAll()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      setFilterVisible(true)
      queueMicrotask(() => filterRef.current?.focus())
      return
    }
    if (isNavKey(event.key)) {
      event.preventDefault()
      const action = navigateTree(state.projection, state.focusedPath, event.key)
      if (action.expand) {
        model.setExpanded(action.expand, true)
        onExpandChange?.(action.expand, true)
        void boundRef.current?.ensureDirectoryLoaded(action.expand)
        return
      }
      if (action.collapse) {
        model.setExpanded(action.collapse, false)
        onExpandChange?.(action.collapse, false)
      }
      if (action.focus) {
        const mode = action.collapse || !event.shiftKey ? 'replace' : 'range'
        model.select(action.focus, mode, 'keyboard')
        requestRowFocus(action.focus)
      }
      return
    }

    const focusedRowIndex =
      state.focusedPath !== undefined
        ? state.projection.rowIndexByPath.get(state.focusedPath)
        : undefined
    const focusedCandidate =
      focusedRowIndex !== undefined ? state.projection.rows[focusedRowIndex] : undefined
    const focusedRow = focusedCandidate?.type === 'entry' ? focusedCandidate : undefined
    if (
      !externalCommands?.has('toggleMark') &&
      event.key === ' ' &&
      focusedRow &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      event.preventDefault()
      model.select(focusedRow.path, 'toggle', 'keyboard')
      return
    }
    if (event.key === 'Enter' && focusedRow) {
      event.preventDefault()
      if (focusedRow.kind === 'directory') {
        toggleDirectory(focusedRow.path)
      } else {
        onOpenFile?.(focusedRow.path, { shouldFocusEditor: true, origin: 'keyboard' })
      }
      return
    }
    if (!externalCommands?.has('rename') && event.key === 'F2' && writable && focusedRow) {
      event.preventDefault()
      beginRename(state.focusedPath ?? focusedRow.path)
      return
    }
    if (
      !externalCommands?.has('delete') &&
      (event.key === 'Delete' || event.key === 'Backspace') &&
      writable
    ) {
      event.preventDefault()
      void requestDeletePaths(state.focusedPath ?? focusedRow?.path)
      return
    }
    if ((event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) && focusedRow) {
      event.preventDefault()
      const anchor = targetEl?.closest<HTMLElement>('[data-wb-tree-row]')
      if (anchor) openMenuFor(focusedRow, anchor)
      return
    }
    if (isFilterSeedKey(event)) {
      event.preventDefault()
      setFilterVisible(true)
      model.setFilter(state.filter + event.key)
      queueMicrotask(() => filterRef.current?.focus())
    }
  }

  function resolveTouchDropTarget(
    clientX: number,
    clientY: number,
    sources: readonly string[],
  ): { readonly directory: string; readonly segmentPath?: string } | null {
    const scroller = scrollerRef.current
    const hit = scroller?.ownerDocument.elementFromPoint?.(clientX, clientY)
    if (!scroller || !hit || hit.closest('[data-wb-tree-scroller]') !== scroller) return null
    const segmentPath = hit.closest<HTMLElement>('[data-wb-drop-segment]')?.dataset.wbDropSegment
    const row = hit.closest<HTMLElement>('[data-wb-tree-row]')
    const kind = row?.dataset.kind === 'directory' ? 'directory' : 'file'
    const directory = segmentPath ?? targetDirectory(row?.dataset.path, kind)
    if (!canMoveInto(sources, directory) || (canDrop && !canDrop(sources, directory))) return null
    return { directory, segmentPath }
  }

  function clearDragState(): void {
    clearHoverOpen()
    draggingPathsRef.current = []
    setDragOwner(null)
    setTouchDragging(false)
    setDropTarget(null)
    setTouchDragY(null)
  }

  function handleRowDragStart(row: TreeEntryRow, event: DragEvent<HTMLElement>): void {
    if (!isCurrentlyWritable()) return
    const paths = visibleDragSources(model, row.path)
    if (canDrag && !canDrag(paths)) {
      event.preventDefault()
      return
    }
    draggingPathsRef.current = topLevelPaths(paths)
    setDragOwner(row.path)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(TREE_DRAG_MIME, JSON.stringify(paths))
  }

  function resolveWritableRowDrag(
    row: TreeEntryRow,
    segmentPath: string | undefined,
    event: DragEvent<HTMLElement>,
  ): {
    readonly destDir: string
    readonly sources: readonly string[]
    readonly external: boolean
  } | null {
    if (!isCurrentlyWritable()) return null
    const sources = draggingPathsRef.current
    const destDir = segmentPath ?? targetDirectory(row.path, row.kind)
    if (sources.length === 0) {
      if (!onExternalDrop || !event.dataTransfer?.types.includes('Files')) return null
      return { destDir, sources, external: true }
    }
    return { destDir, sources, external: false }
  }

  function handleRowDragOver(
    row: TreeEntryRow,
    segmentPath: string | undefined,
    event: DragEvent<HTMLElement>,
  ): void {
    const resolved = resolveWritableRowDrag(row, segmentPath, event)
    if (!resolved) return
    if (resolved.external) {
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      setDropTarget({ directory: resolved.destDir, segmentPath })
      if (resolved.destDir) scheduleHoverOpen(resolved.destDir)
      return
    }
    if (!canMoveInto(resolved.sources, resolved.destDir)) return
    if (canDrop && !canDrop(resolved.sources, resolved.destDir)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget({ directory: resolved.destDir, segmentPath })
    if (resolved.destDir) scheduleHoverOpen(resolved.destDir)
  }

  function handleRowDrop(
    row: TreeEntryRow,
    segmentPath: string | undefined,
    event: DragEvent<HTMLElement>,
  ): void {
    const resolved = resolveWritableRowDrag(row, segmentPath, event)
    if (!resolved) return
    event.preventDefault()
    event.stopPropagation()
    clearDragState()
    if (resolved.external) {
      onExternalDrop?.(resolved.destDir, event.dataTransfer)
      return
    }
    void executeMove(resolved.sources, resolved.destDir)
  }

  function handleDragEnd(): void {
    clearDragState()
  }

  function handleTouchPointerDown(row: TreeEntryRow, event: PointerEvent<HTMLElement>): void {
    if (!isCurrentlyWritable() || event.pointerType !== 'touch' || touchDragRef.current) return
    const el = event.currentTarget
    el.setAttribute('draggable', 'false')
    const pointerId = event.pointerId
    const timer = window.setTimeout(() => {
      const current = touchDragRef.current
      if (!current || current.pointerId !== pointerId) return
      const sources = visibleDragSources(model, row.path)
      if (canDrag && !canDrag(sources)) {
        current.timer = undefined
        return
      }
      current.timer = undefined
      current.active = true
      current.sources = topLevelPaths(sources)
      setDragOwner(row.path)
      setTouchDragging(true)
      setTouchDragY(current.startY)
      if (typeof el.setPointerCapture === 'function') {
        try {
          el.setPointerCapture(pointerId)
        } catch {
          // Pointer capture is optional on synthetic events.
        }
      }
    }, TOUCH_DRAG_HOLD_MS)
    touchDragRef.current = {
      timer,
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      element: el,
      active: false,
      sources: [],
    }
  }

  function handleTouchPointerMove(event: PointerEvent<HTMLElement>): void {
    const active = touchDragRef.current
    if (!active || event.pointerId !== active.pointerId) return
    if (!active.active) {
      if (
        active.timer !== undefined &&
        Math.hypot(event.clientX - active.startX, event.clientY - active.startY) >
          TOUCH_DRAG_TOLERANCE_PX
      ) {
        window.clearTimeout(active.timer)
        active.timer = undefined
      }
      return
    }
    event.preventDefault()
    setTouchDragY(event.clientY)
    const target = resolveTouchDropTarget(event.clientX, event.clientY, active.sources)
    setDropTarget(target)
    if (target?.directory) scheduleHoverOpen(target.directory)
    else clearHoverOpen()
  }

  function handleTouchPointerUp(event: PointerEvent<HTMLElement>): void {
    const active = touchDragRef.current
    if (!active || event.pointerId !== active.pointerId) return
    if (active.timer !== undefined) window.clearTimeout(active.timer)
    active.element.setAttribute('draggable', writable ? 'true' : 'false')
    if (typeof active.element.releasePointerCapture === 'function') {
      try {
        active.element.releasePointerCapture(active.pointerId)
      } catch {
        // Ignore if capture was not acquired.
      }
    }
    touchDragRef.current = null
    if (!active.active) return

    touchSuppressClickUntilRef.current = Date.now() + 400
    const finalTarget = resolveTouchDropTarget(event.clientX, event.clientY, active.sources)
    const sources = active.sources
    clearDragState()
    if (finalTarget && sources.length > 0) {
      void executeMove(sources, finalTarget.directory)
    }
  }

  function handleTouchPointerCancel(event: PointerEvent<HTMLElement>): void {
    const active = touchDragRef.current
    if (!active || event.pointerId !== active.pointerId) return
    if (active.timer !== undefined) window.clearTimeout(active.timer)
    active.element.setAttribute('draggable', writable ? 'true' : 'false')
    touchDragRef.current = null
    if (active.active) clearDragState()
  }

  const projection = state.projection
  const activeParentPath = state.focusedPath ? parentOf(state.focusedPath) : undefined
  const activeIndex =
    state.focusedPath !== undefined ? (projection.rowIndexByPath.get(state.focusedPath) ?? -1) : -1
  const firstEntryIndex = projection.firstEntryRowIndex
  const tabStopIndex = activeIndex >= 0 ? activeIndex : firstEntryIndex

  const parkedIndices = useMemo(() => {
    const dragIndex = dragOwner !== null ? (projection.rowIndexByPath.get(dragOwner) ?? -1) : -1
    const candidates = [
      projection.draftRowIndex,
      projection.editingRowIndex,
      activeIndex,
      tabStopIndex,
      dragIndex,
    ]
    const unique = new Set<number>()
    for (const idx of candidates) {
      if (idx >= 0) unique.add(idx)
    }
    // Sort the new array in place on every range change.
    const parked = Array.from(unique)
    parked.sort((a, b) => a - b)
    return parked
  }, [projection, activeIndex, tabStopIndex, dragOwner])

  const menuRow = contextMenu.row
  const baseMenuItems: readonly ContextMenuItem[] =
    menuRow && writable
      ? [
          {
            id: 'new-file',
            label: 'New file',
            testId: 'wb-tree-ctx-new-file',
            onSelect: () => beginCreate(targetDirectory(menuRow.path, menuRow.kind), 'file'),
          },
          {
            id: 'new-folder',
            label: 'New folder',
            testId: 'wb-tree-ctx-new-folder',
            onSelect: () => beginCreate(targetDirectory(menuRow.path, menuRow.kind), 'directory'),
          },
          {
            id: 'rename',
            label: 'Rename',
            hint: 'F2',
            separatorBefore: true,
            testId: 'wb-tree-ctx-rename',
            onSelect: () => beginRename(menuRow.path),
          },
          {
            id: 'delete',
            label: 'Delete',
            hint: '⌫',
            danger: true,
            disabled: !canDelete,
            separatorBefore: true,
            testId: 'wb-tree-ctx-delete',
            onSelect: () => void requestDeletePaths(menuRow.path, true),
          },
        ]
      : []
  const extraItems: readonly ContextMenuItem[] =
    menuRow && extraContextMenuItems ? extraContextMenuItems(menuRow) : []
  const menuItems: readonly ContextMenuItem[] = baseMenuItems.concat(extraItems)

  return (
    <div
      ref={setRootEl}
      data-wb-tree=''
      className={className ? `wb-tree ${className}` : 'wb-tree'}
      style={style}
    >
      {filterVisible ? (
        <div className='wb-tree-filter-bar'>
          <FilterField
            ref={filterRef}
            aria-label='Filter files'
            placeholder={filterPlaceholder}
            value={state.filter}
            onValueChange={(next) => model.setFilter(next)}
            onEscapeEmpty={() => {
              const current = model.getSnapshot()
              const focused = current.focusedPath
              const target =
                focused && current.projection.entryIndexByPath.has(focused)
                  ? focused
                  : current.projection.entries[0]?.path
              if (!target) return false
              requestRowFocus(target)
              return true
            }}
            onArrowDown={() => {
              const current = model.getSnapshot()
              const focused = current.focusedPath
              const target =
                focused && current.projection.entryIndexByPath.has(focused)
                  ? focused
                  : current.projection.entries[0]?.path
              if (target) {
                model.select(target, 'replace', 'keyboard')
                requestRowFocus(target)
              }
            }}
          />
        </div>
      ) : null}

      <FileTreeViewport
        projection={projection}
        parkedIndices={parkedIndices}
        activeIndex={scrollRequest.index >= 0 ? scrollRequest.index : activeIndex}
        scrollSeq={scrollRequest.seq}
        scrollBehavior={scrollRequest.behavior}
        scrollAlign={scrollRequest.align}
        rowHeight={rowHeight}
        initialScrollTop={initialScrollTop}
        deferInitialScroll={
          adapter?.lazy
            ? hasPendingInitialLazyLoads(model, adapter.lazy, initialExpandedPaths, state.expanded)
            : state.rows.length === 0
        }
        onScrollTopChange={onScrollTopChange}
        scrollerRef={scrollerRef}
        hasEntryTabStop={tabStopIndex >= 0}
        label={label}
        focusModality={state.focusModality}
        dragging={dragOwner !== null}
        touchDragging={touchDragging}
        touchDragY={touchDragY}
        directDomUpdates={directDomUpdates}
        onKeyDown={handleTreeKeyDown}
        onSelectStickyAncestor={(dirPath) => model.select(dirPath, 'replace', 'pointer')}
        onRootContextMenu={
          onRequestContextMenu
            ? (event) => openMenuFor(null, { x: event.clientX, y: event.clientY })
            : undefined
        }
        onRootDragLeave={() => {
          clearHoverOpen()
          setDropTarget(null)
        }}
        onRootDragOver={(event) => {
          if (!isCurrentlyWritable()) return
          const sources = draggingPathsRef.current
          if (sources.length === 0) {
            if (!onExternalDrop || !event.dataTransfer?.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            setDropTarget({ directory: '' })
            return
          }
          if (!canMoveInto(sources, '')) return
          if (canDrop && !canDrop(sources, '')) return
          event.preventDefault()
          setDropTarget({ directory: '' })
        }}
        onRootDrop={(event) => {
          if (!isCurrentlyWritable()) return
          const sources = draggingPathsRef.current
          if (sources.length === 0) {
            if (!onExternalDrop || !event.dataTransfer?.types.includes('Files')) return
            event.preventDefault()
            clearDragState()
            onExternalDrop('', event.dataTransfer)
            return
          }
          event.preventDefault()
          clearDragState()
          void executeMove(sources, '')
        }}
        renderRow={(row, index) => {
          if (row.type === 'draft') {
            const siblings = new Set(model.index.getChildren(row.parent).map((e) => e.name))
            return (
              <FileTreeDraftRow
                row={row}
                siblingNames={siblings}
                onCommit={(parent, kind, name) => void commitCreate(parent, kind, name)}
                onCancel={() => model.setDraft(undefined)}
              />
            )
          }
          if (row.type !== 'entry') {
            return (
              <FileTreeStatusRow row={row} onRetry={(dir) => retryFileTreeSource(model, dir)} />
            )
          }
          const siblings = row.editing
            ? new Set(model.index.getChildren(parentOf(row.path)).map((entry) => entry.name))
            : NO_SIBLINGS
          const rowSelected = isTreeRowSelected(row, state.selected)
          const rowFocused = isTreeRowFocused(row, state.focusedPath)
          const rowSelectionEdge = rowSelected
            ? computeRowSelectionEdge(projection.rows, index, state.selected)
            : undefined
          return (
            <FileTreeRow
              row={row}
              selected={rowSelected}
              focused={rowFocused}
              selectionEdge={rowSelectionEdge}
              activeParentPath={activeParentPath}
              dropTargetDirectory={dropTarget?.directory}
              dropTargetSegment={dropTarget?.segmentPath}
              canDrag={writable}
              siblingNames={siblings}
              isTabStop={index === tabStopIndex}
              active={activePath === row.path}
              loading={loadingPaths?.has(row.path) ?? false}
              decoration={renderRowDecoration?.(row)}
              focusSeq={
                focusRequest &&
                (focusRequest.path === row.path ||
                  (row.segments?.some((seg) => seg.path === focusRequest.path) ?? false))
                  ? focusRequest.seq
                  : undefined
              }
              canFocus={focusRequest?.canFocus}
              onFocusHandled={handleFocusHandled}
              onRowElementChange={onRowElementChange}
              onRowFocus={(focusedEntry) => {
                const current = model.getSnapshot()
                const alreadyFocused =
                  current.focusedPath === focusedEntry.path ||
                  (focusedEntry.segments?.some((seg) => seg.path === current.focusedPath) ?? false)
                if (!alreadyFocused) {
                  model.setFocusedPath(
                    focusedEntry.path,
                    current.focusedPath === undefined ? 'keyboard' : current.focusModality,
                  )
                }
              }}
              onActivate={handleActivateRow}
              onDoubleClickRename={
                writable
                  ? (targetRow, targetPath) => beginRename(targetPath ?? targetRow.path)
                  : undefined
              }
              onToggleDirectory={toggleDirectory}
              onSegmentClick={handleSegmentClick}
              onContextMenu={(targetRow, event) => {
                if (!state.selected.has(targetRow.path)) {
                  model.select(targetRow.path, 'replace', 'pointer')
                }
                openMenuFor(targetRow, { x: event.clientX, y: event.clientY })
              }}
              onCommitRename={(from, next) => void commitRename(from, next)}
              onCancelDraft={() => {
                model.setDraft(undefined)
                requestRowFocus(row.path)
              }}
              onHoverPrefetch={(path) => adapter?.prefetch?.(path)}
              onRowDragStart={handleRowDragStart}
              onRowDragOver={handleRowDragOver}
              onRowDrop={handleRowDrop}
              onRowDragEnd={handleDragEnd}
              onTouchPointerDown={handleTouchPointerDown}
              onTouchPointerMove={handleTouchPointerMove}
              onTouchPointerUp={handleTouchPointerUp}
              onTouchPointerCancel={handleTouchPointerCancel}
            />
          )
        }}
      />

      {!onRequestContextMenu ? (
        <PointContextMenu
          open={contextMenu.open && menuItems.length > 0}
          x={contextMenu.x}
          y={contextMenu.y}
          items={menuItems}
          label='File tree actions'
          onOpenChange={(open) => setContextMenu((prev) => ({ ...prev, open }))}
        />
      ) : null}

      {!onRequestDelete ? (
        <ConfirmDialog
          open={(writable || deleting) && deleteTarget !== null && deleteTarget.targets.length > 0}
          title={
            deleteTarget && deleteTarget.targets.length === 1
              ? `Delete ${baseName(deleteTarget.targets[0]?.path ?? '')}?`
              : `Delete ${deleteTarget?.targets.length ?? 0} items?`
          }
          description='These paths will be removed from the workspace.'
          details={
            <pre className='wb-tree-delete-paths' aria-label='Paths to delete'>
              {deleteTarget?.targets.map(({ path }) => path).join('\n')}
            </pre>
          }
          error={deleteError}
          confirmLabel={deleteError ? 'Retry' : 'Delete'}
          danger
          busy={deleting}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  )
}
