import {
  createIndexedTreeSource,
  type DirectoryLoadState,
  type DirEntry,
  type FileTreeGitState,
  type IndexedTreePatch,
  type IndexedTreeSnapshot,
  type LazyInvalidationEvent,
  type OptimisticTreeMutation,
} from '../../core/index'
import { describe, expect, it, vi } from 'vitest'
import {
  bindFileSystemAdapter,
  canMoveInto,
  computeRowSelectionEdge,
  computeStickyAncestors,
  computeTreeProjection,
  computeVisibleRows,
  FileTreeIndex,
  FileTreeModel,
  navigateTree,
  prepareFileTreeInput,
  rangeBetween,
  renameSelection,
  splitFilename,
  topLevelPaths,
  validateEntryName,
  type TreeEntryRow,
  type TreeNavigationKey,
} from '../index'
import { createSubscribable } from '../../core/subscribable'
import { createTestFileSystemAdapter } from './fixtures'

function createLazyFilterInvalidationFixture(initialFiles: readonly string[]) {
  const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
  const rootListeners = new Set<() => void>()
  const otherListeners = new Set<() => void>()
  let rootState: DirectoryLoadState = {
    status: 'loaded',
    entries: [
      { name: 'closed', kind: 'directory' },
      { name: 'open.ts', kind: 'file' },
    ],
  }
  const idleState: DirectoryLoadState = { status: 'idle' }
  let workspaceFiles = initialFiles.slice()
  let failListFiles = false
  let deferListFiles = false
  let pendingList: ReturnType<typeof Promise.withResolvers<readonly string[]>> | null = null

  function listFiles(): Promise<readonly string[]> {
    if (deferListFiles) {
      pendingList = Promise.withResolvers<readonly string[]>()
      return pendingList.promise
    }
    if (failListFiles) return Promise.reject(new Error('list failed'))
    return Promise.resolve(workspaceFiles.slice())
  }

  const adapter = createTestFileSystemAdapter({
    workspaceId: 'lazy-filter',
    listFiles,
    readText: async () => undefined,
    size: async () => undefined,
    lazy: {
      getDirectoryState(dirPath) {
        const isRoot = dirPath === ''
        const listeners = isRoot ? rootListeners : otherListeners
        return {
          getSnapshot: () => (isRoot ? rootState : idleState),
          subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
      },
      async loadDirectory(dirPath) {
        if (dirPath !== '') return
        for (const listener of rootListeners) listener()
      },
      subscribeInvalidation(listener) {
        invListeners.add(listener)
        return () => invListeners.delete(listener)
      },
    },
  })

  return {
    adapter,
    setWorkspaceFiles(next: readonly string[]) {
      workspaceFiles = next.slice()
    },
    setRootState(next: DirectoryLoadState) {
      rootState = next
    },
    setFailListFiles(fail: boolean) {
      failListFiles = fail
    },
    setDeferListFiles(defer: boolean) {
      deferListFiles = defer
    },
    emitInvalidation(event: LazyInvalidationEvent) {
      for (const listener of invListeners) listener(event)
    },
    resolvePendingList(paths: readonly string[]) {
      if (!pendingList) throw new Error('Expected a pending listFiles request')
      pendingList.resolve(paths)
      pendingList = null
    },
  }
}

describe('@shaulavo/workbench-tree engine', () => {
  it('projects one directory row when a file path also has descendants', () => {
    const raw = ['src', 'src/index.ts', 'src/']
    const entries: IndexedTreeSnapshot['entries'] = [
      { path: 'src', kind: 'file' },
      { path: 'src/index.ts', kind: 'file' },
      { path: 'src', kind: 'directory' },
    ]
    for (const index of [
      FileTreeIndex.fromPaths(raw),
      FileTreeIndex.fromPaths(raw.toReversed()),
      FileTreeIndex.fromSnapshot({
        revision: 1,
        entries,
        loadedDirectoryPaths: new Set(['', 'src']),
      }),
    ]) {
      expect(index.getChildren('')).toEqual([{ name: 'src', kind: 'directory' }])
      expect(index.entryCount).toBe(2)
    }
  })

  it('rejects invalid workspace segments while accepting outer path markers', () => {
    const index = FileTreeIndex.fromPaths([
      '/src/',
      '/src/valid.ts',
      'src/../escape.ts',
      'src/./wrong.ts',
      'src//duplicate.ts',
      'src/nul\0byte.ts',
      'src/back\\slash.ts',
    ])
    // `/` is the only separator: a literal backslash is an ordinary POSIX name character.
    expect(index.getChildren('src')).toEqual([
      { kind: 'file', name: 'back\\slash.ts' },
      { kind: 'file', name: 'valid.ts' },
    ])
    expect(index.entryCount).toBe(3)
  })

  it('coalesces indexed gaps and ignores an older resync snapshot', async () => {
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>({
      revision: 1,
      entries: [],
      loadedDirectoryPaths: new Set(['']),
    })
    let emit: (patch: IndexedTreePatch) => void = () => {}
    const resync = Promise.withResolvers<void>()
    const requestResync = vi.fn(() => resync.promise)
    const model = new FileTreeModel()
    const adapter = {
      listFiles: async () => [],
      indexed: {
        snapshot,
        subscribePatches(listener: (patch: IndexedTreePatch) => void) {
          emit = listener
          return () => {}
        },
        requestResync,
      },
    }
    const bound = bindFileSystemAdapter(model, adapter)

    emit({ kind: 'create', baseRevision: 3, nextRevision: 4, path: 'gap.ts', entryKind: 'file' })
    emit({ kind: 'create', baseRevision: 4, nextRevision: 5, path: 'next.ts', entryKind: 'file' })
    for (const revision of [5, 4]) {
      snapshot.set({
        revision,
        entries: [{ path: `rev-${revision}.ts`, kind: 'file' }],
        loadedDirectoryPaths: new Set(['']),
      })
    }
    resync.resolve()
    await resync.promise
    bound.dispose()
    expect(requestResync).toHaveBeenCalledTimes(1)
    expect(model.index.revision).toBe(5)
    expect(model.index.hasPath('rev-5.ts')).toBe(true)
  })

  it('reloads an expanded directory after its obsolete request completes during reset', async () => {
    const rootListing = {
      status: 'loaded',
      entries: [{ name: 'folder', kind: 'directory' }],
    } satisfies DirectoryLoadState
    const root = createSubscribable<DirectoryLoadState>(rootListing)
    const folder = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const previous = Promise.withResolvers<void>()
    let invalidate: (event: LazyInvalidationEvent) => void = () => {}
    let childLoads = 0
    const model = new FileTreeModel({ initialExpanded: ['folder'] })
    const binding = bindFileSystemAdapter(model, {
      listFiles: async () => [],
      lazy: {
        getDirectoryState: (dir) => (dir ? folder : root),
        async loadDirectory(dir) {
          if (!dir) {
            root.set({ ...rootListing })
            return
          }
          childLoads += 1
          if (childLoads === 1) await previous.promise
          const name = childLoads === 1 ? 'obsolete.ts' : 'current.ts'
          folder.set({ status: 'loaded', entries: [{ name, kind: 'file' }] })
        },
        subscribeInvalidation(listener) {
          invalidate = listener
          return () => {}
        },
      },
    })
    try {
      expect(childLoads).toBe(1)
      invalidate({ reset: true, directories: [], operations: [] })
      await binding.ensureDirectoryLoaded('')
      previous.resolve()
      await vi.waitFor(() => expect(model.index.hasPath('folder/current.ts')).toBe(true))
      expect(model.index.hasPath('folder/obsolete.ts')).toBe(false)
      expect(childLoads).toBe(2)
    } finally {
      binding.dispose()
    }
  })

  it('retires every missing entry when an updated lazy listing removes adjacent siblings', () => {
    const index = FileTreeIndex.fromPaths(['first/', 'first/nested.ts', 'second.ts', 'stay.ts'])
    index.setLazyDirectoryState('', {
      status: 'loaded',
      entries: [{ name: 'stay.ts', kind: 'file' }],
    })
    expect(index.getChildren('')).toEqual([{ name: 'stay.ts', kind: 'file' }])
    expect(index.hasPath('first/nested.ts')).toBe(false)
    expect(index.hasPath('second.ts')).toBe(false)
    expect(index.entryCount).toBe(1)
  })

  it('retires only missing children after a lazy reset and forgets the old range anchor', async () => {
    const fixture = createLazyFilterInvalidationFixture([])
    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, fixture.adapter)
    model.setSelectedPaths(['closed/deep.ts', 'open.ts'], { focusedPath: 'open.ts' })
    model.setDraft({ mode: 'rename', path: 'open.ts', text: 'open.ts' })
    const before = model.getSnapshot()
    const closed = { name: 'closed', kind: 'directory' } as const
    fixture.setRootState({ status: 'loaded', entries: [closed] })
    fixture.emitInvalidation({ reset: true, directories: [], operations: [] })
    expect(model.getSnapshot().draft).toBe(before.draft)
    await bound.ensureDirectoryLoaded('')
    expect(model.getSelectedPaths()).toEqual(['closed/deep.ts'])
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSnapshot().draft).toBeUndefined()
    expect(Array.from(before.selected)).toEqual(['closed/deep.ts', 'open.ts'])

    fixture.setRootState({ status: 'loaded', entries: [closed, { name: 'open.ts', kind: 'file' }] })
    await bound.ensureDirectoryLoaded('', { force: true })
    model.select('closed', 'range')
    expect(model.getSelectedPaths()).toEqual(['closed'])
    bound.dispose()
  })

  it('keeps a pending lazy move source but retires a missing sibling during the same refresh', async () => {
    const fixture = createLazyFilterInvalidationFixture(['open.ts', 'closed/deep.ts'])
    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, fixture.adapter)
    model.setFilter('ts')
    await Promise.resolve()
    model.setSelectedPaths(['closed/deep.ts', 'open.ts'], { focusedPath: 'open.ts' })
    model.setDraft({ mode: 'rename', path: 'closed/deep.ts', text: 'deep.ts' })
    const move = { from: 'open.ts', to: 'renamed.ts', entryKind: 'file' } as const
    const edits = [{ kind: 'move', moves: [move] }] as const
    const operationId = model.beginOptimistic(edits)

    fixture.setRootState({ status: 'loaded', entries: [] })
    await bound.ensureDirectoryLoaded('', { force: true })
    expect(model.getSelectedPaths()).toEqual(['open.ts'])
    expect(model.getSnapshot().focusedPath).toBe('open.ts')
    expect(model.getSnapshot().draft).toBeUndefined()

    fixture.setRootState({ status: 'loaded', entries: [{ name: move.to, kind: 'file' }] })
    fixture.emitInvalidation({
      reset: false,
      directories: [''],
      operations: [{ kind: 'move', from: move.from, to: move.to }],
      operationId,
    })
    await bound.ensureDirectoryLoaded('')
    model.finishOptimistic(operationId, edits, true)
    expect(model.getSelectedPaths()).toEqual([move.to])
    expect(model.getSnapshot().focusedPath).toBe(move.to)
    bound.dispose()
  })

  it.each(['filter', 'reset'])(
    'preserves the selected child of a pending move destination across a %s refresh',
    async (refresh) => {
      const fixture = createLazyFilterInvalidationFixture(['closed/deep.ts', 'open.ts'])
      const model = new FileTreeModel()
      const bound = bindFileSystemAdapter(model, fixture.adapter)
      if (refresh === 'filter') {
        model.setFilter('deep')
        await vi.waitFor(() => expect(model.getEntryKind('closed/deep.ts')).toBe('file'))
      } else {
        model.index.setLazyDirectoryState('closed', {
          status: 'loaded',
          entries: [{ name: 'deep.ts', kind: 'file' }],
        })
        model.notifyIndexChange()
      }
      const move = { from: 'closed', to: 'lib', entryKind: 'directory' } as const
      const edits = [{ kind: 'move', moves: [move] }] as const
      const operationId = model.beginOptimistic(edits)
      const child = 'lib/deep.ts'
      if (refresh === 'reset') model.setExpanded(move.to, true)
      expect(model.getEntryKind(child)).toBe('file')
      model.select(child)

      fixture.setRootState({ status: 'loaded', entries: [{ name: move.from, kind: 'directory' }] })
      if (refresh === 'reset') {
        fixture.emitInvalidation({ reset: true, directories: [], operations: [] })
      }
      await bound.ensureDirectoryLoaded('', { force: true })
      expect(model.index.getKind(move.to)).toBe('directory')
      expect(model.index.getConfirmedKind(move.to)).toBeUndefined()
      expect(model.index.hasPath(child)).toBe(false)
      expect(model.getSelectedPaths()).toEqual([child])
      expect(model.getSnapshot().focusedPath).toBe(child)

      fixture.setWorkspaceFiles([child])
      fixture.setRootState({ status: 'loaded', entries: [{ name: move.to, kind: 'directory' }] })
      fixture.emitInvalidation({
        reset: false,
        directories: [''],
        operations: [{ kind: 'move', from: move.from, to: move.to }],
        operationId,
      })
      await bound.ensureDirectoryLoaded('')
      model.finishOptimistic(operationId, edits, true)
      expect(model.getSelectedPaths()).toEqual([child])
      expect(model.getSnapshot().focusedPath).toBe(child)
      bound.dispose()
    },
  )

  it('keeps a collapsed selection through a lazy reset until its own listing confirms absence', () => {
    const model = new FileTreeModel({ paths: ['closed/old.ts', 'other.ts'] })
    model.select('closed/old.ts')
    model.applyLazyInvalidation({ reset: true, directories: [], operations: [] }, undefined)
    model.index.setLazyDirectoryState('', {
      status: 'loaded',
      entries: [{ name: 'closed', kind: 'directory' }],
    })
    model.notifyIndexChange()
    expect(model.index.hasPath('closed/old.ts')).toBe(false)
    expect(model.getSelectedPaths()).toEqual(['closed/old.ts'])

    model.index.setLazyDirectoryState('closed', { status: 'loaded', entries: [] })
    model.notifyIndexChange()
    expect(model.getSelectedPaths()).toEqual([])
    expect(model.getSnapshot().focusedPath).toBeUndefined()
  })

  describe('a selected file that disappears while its folder is moving', () => {
    const move = { from: 'src', to: 'lib', entryKind: 'directory' } as const
    const edits = [{ kind: 'move', moves: [move] }] as const
    const rename = (path: string) =>
      ({ mode: 'rename', path, text: path.split('/').at(-1)! }) as const

    function list(model: FileTreeModel, dir: string, names: readonly string[]): void {
      const entries = names.map((name): DirEntry => ({
        name,
        kind: name.includes('.') ? 'file' : 'directory',
      }))
      model.index.setLazyDirectoryState(dir, { status: 'loaded', entries })
      model.notifyIndexChange()
    }

    function startMove() {
      const model = new FileTreeModel()
      list(model, '', ['src'])
      list(model, 'src', ['a.ts', 'b.ts'])
      model.select('src/a.ts')
      model.setDraft(rename('src/a.ts'))
      const operationId = model.beginOptimistic(edits)
      const confirm = () => {
        const operations = [{ kind: 'move', from: move.from, to: move.to }] as const
        const event = { reset: false, directories: [''], operations, operationId }
        model.applyLazyInvalidation(event, undefined)
        model.finishOptimistic(operationId, edits, true)
        list(model, '', ['lib'])
      }
      const reject = () => model.finishOptimistic(operationId, [], true)
      return { model, confirm, reject }
    }

    function expectState(model: FileTreeModel, path: string | undefined): void {
      const { draft, focusedPath } = model.getSnapshot()
      expect(model.getSelectedPaths()).toEqual(path ? [path] : [])
      expect(focusedPath).toBe(path)
      expect(draft).toEqual(path ? rename(path) : undefined)
    }

    it('forgets the file when the first listing after the move lacks it', () => {
      const { model, confirm } = startMove()
      list(model, 'src', ['b.ts'])
      expectState(model, 'src/a.ts')
      confirm()
      expectState(model, 'lib/a.ts')
      list(model, 'lib', ['b.ts'])
      expectState(model, undefined)
      list(model, 'lib', ['a.ts', 'b.ts'])
      expectState(model, undefined)
    })

    it('keeps the file when the first listing after the move has it', () => {
      const { model, confirm } = startMove()
      list(model, 'src', [])
      confirm()
      list(model, 'lib', ['a.ts', 'b.ts'])
      expectState(model, 'lib/a.ts')
    })

    it('forgets the file when the new folder is listed before the move settles', () => {
      const { model, confirm } = startMove()
      list(model, '', ['lib'])
      expectState(model, 'src/a.ts')
      list(model, 'lib', ['b.ts'])
      expectState(model, undefined)
      confirm()
      list(model, 'lib', ['a.ts', 'b.ts'])
      expectState(model, undefined)
    })

    it('keeps a file still in the old folder when a partly filled new folder is listed', () => {
      const { model, reject } = startMove()
      list(model, '', ['lib', 'src'])
      list(model, 'lib', ['b.ts'])
      expectState(model, 'src/a.ts')
      reject()
      expectState(model, 'src/a.ts')
    })

    it.each([
      { names: ['b.ts'], path: undefined },
      { names: ['a.ts', 'b.ts'], path: 'src/a.ts' },
    ])('follows the old folder listing $names when the move is rejected', ({ names, path }) => {
      const { model, reject } = startMove()
      list(model, 'src', names)
      expectState(model, 'src/a.ts')
      reject()
      expectState(model, path)
      list(model, 'src', ['a.ts', 'b.ts'])
      expectState(model, path)
    })

    it.each([
      { selected: 'src/a.ts', names: ['a.ts', 'b.ts'], path: 'src/a.ts' },
      { selected: 'src/a.ts', names: ['b.ts'], path: undefined },
      { selected: 'lib/a.ts', names: ['a.ts', 'b.ts'], path: 'src/a.ts' },
      { selected: 'lib/a.ts', names: ['b.ts'], path: undefined },
    ])(
      'keeps $selected after a reset and a rejected move until the old folder lists $names',
      ({ selected, names, path }) => {
        const { model, reject } = startMove()
        model.select(selected)
        model.setDraft(rename(selected))
        model.applyLazyInvalidation({ reset: true, directories: [], operations: [] }, undefined)
        expect(model.index.hasPath(selected)).toBe(false)
        reject()
        expectState(model, 'src/a.ts')
        list(model, '', ['src'])
        expectState(model, 'src/a.ts')
        list(model, 'src', names)
        expectState(model, path)
      },
    )

    it('follows the latest indexed snapshot when the move is rejected', () => {
      const model = new FileTreeModel()
      const publish = (revision: number, files: readonly string[]) =>
        model.replaceSnapshot({
          revision,
          entries: files.map((path) => ({ path, kind: 'file' })),
          loadedDirectoryPaths: new Set(['']),
        })
      model.connectSource({
        listFiles: async () => [],
        indexed: {
          snapshot: createSubscribable<IndexedTreeSnapshot | undefined>(undefined),
          subscribePatches: () => () => {},
          requestResync: async () => {},
        },
      })
      publish(1, ['src/a.ts', 'src/b.ts'])
      model.select('src/a.ts')
      model.setDraft(rename('src/a.ts'))
      const operationId = model.beginOptimistic(edits)
      publish(2, ['src/b.ts'])
      expectState(model, 'src/a.ts')
      model.finishOptimistic(operationId, [], true)
      expectState(model, undefined)
    })

    it('forgets the file when the old folder is gone after a reset and a rejected move', () => {
      const { model, reject } = startMove()
      model.applyLazyInvalidation({ reset: true, directories: [], operations: [] }, undefined)
      list(model, '', ['other'])
      reject()
      expectState(model, undefined)
    })
  })

  it('keeps a failed lazy reload stale and ignores any result from an invalidated generation', async () => {
    const root = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'folder', kind: 'directory' }],
    })
    const folder = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'old.ts', kind: 'file' }],
    })
    let invalidate: (event: LazyInvalidationEvent) => void = () => {}
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const loadDirectory = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockImplementation(async () => {
        folder.set({ status: 'loaded', entries: [{ name: 'current.ts', kind: 'file' }] })
      })
    const model = new FileTreeModel({ initialExpanded: ['folder'] })
    const bound = bindFileSystemAdapter(model, {
      listFiles: async () => [],
      lazy: {
        getDirectoryState: (dir) => (dir ? folder : root),
        loadDirectory,
        subscribeInvalidation(listener) {
          invalidate = listener
          return () => {}
        },
      },
    })
    expect(model.index.hasPath('folder/old.ts')).toBe(true)
    model.select('folder/old.ts')
    model.setDraft({ mode: 'rename', path: 'folder/old.ts', text: 'old.ts' })
    const event = { directories: ['folder'], operations: [], reset: false }
    invalidate(event)
    const pending = bound.ensureDirectoryLoaded('folder')
    invalidate(event)
    folder.set({ status: 'loaded', entries: [{ name: 'obsolete.ts', kind: 'file' }] })
    first.resolve()
    await vi.waitFor(() => expect(loadDirectory).toHaveBeenCalledTimes(2))
    expect(model.index.hasPath('folder/obsolete.ts')).toBe(false)
    second.reject(new Error('offline'))
    await pending
    expect(model.getSelectedPaths()).toEqual(['folder/old.ts'])
    expect(model.getSnapshot().focusedPath).toBe('folder/old.ts')
    expect(model.getSnapshot().draft).toEqual({
      mode: 'rename',
      path: 'folder/old.ts',
      text: 'old.ts',
    })
    expect(bound.isDirectoryStale('folder')).toBe(true)
    expect(model.index.getDirectoryLoadState('folder')).toEqual({
      status: 'error',
      message: 'offline',
      retryable: true,
    })
    await bound.ensureDirectoryLoaded('folder', { force: true })
    expect(bound.isDirectoryStale('folder')).toBe(false)
    expect(model.index.hasPath('folder/current.ts')).toBe(true)
    expect(model.getSelectedPaths()).toEqual([])
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSnapshot().draft).toBeUndefined()
    bound.dispose()
  })

  it("keeps the first indexed recovery in flight across the last binding's disposal and rebind", async () => {
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>({
      revision: 1,
      entries: [],
      loadedDirectoryPaths: new Set(['']),
    })
    const recovery = Promise.withResolvers<void>()
    const requestResync = vi
      .fn()
      .mockReturnValueOnce(recovery.promise)
      .mockResolvedValueOnce(undefined)
    let emit: (patch: IndexedTreePatch) => void = () => {}
    const model = new FileTreeModel()
    const adapter = {
      listFiles: async () => [],
      indexed: {
        snapshot,
        subscribePatches(listener: (patch: IndexedTreePatch) => void) {
          emit = listener
          return () => {}
        },
        requestResync,
      },
    }
    const bound = bindFileSystemAdapter(model, adapter)
    emit({ kind: 'reset', nextRevision: 3 })
    const pending = bound.requestResync()
    bound.dispose()
    const rebound = bindFileSystemAdapter(model, adapter)
    emit({ kind: 'reset', nextRevision: 4 })
    expect(requestResync).toHaveBeenCalledTimes(1)
    expect(rebound.requestResync()).toBe(pending)
    rebound.dispose()

    recovery.reject(new Error('offline'))
    await pending
    const remounted = bindFileSystemAdapter(model, adapter)
    expect(model.getSnapshot().rows).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: 'offline',
        retryable: true,
      }),
    )
    snapshot.set({ revision: 3, entries: [], loadedDirectoryPaths: new Set(['']) })
    expect(model.index.revision).toBe(1)
    const retry = remounted.requestResync()
    expect(remounted.requestResync()).toBe(retry)
    expect(requestResync).toHaveBeenCalledTimes(2)
    snapshot.set({ revision: 4, entries: [], loadedDirectoryPaths: new Set(['']) })
    await retry
    expect(model.index.revision).toBe(4)
    expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
    remounted.dispose()
  })

  it('ignores recovery failures from an earlier workspace activation', async () => {
    const obsolete = Promise.withResolvers<void>()
    const current = Promise.withResolvers<void>()
    const requestResync = vi
      .fn()
      .mockReturnValueOnce(obsolete.promise)
      .mockReturnValueOnce(current.promise)
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>(undefined)
    const adapter = {
      workspaceId: 'original',
      listFiles: async () => [],
      indexed: { snapshot, subscribePatches: () => () => {}, requestResync },
    }
    const model = new FileTreeModel()
    const first = bindFileSystemAdapter(model, adapter)
    const previousRequest = first.requestResync()
    first.dispose()
    const different = bindFileSystemAdapter(model, {
      workspaceId: 'different',
      listFiles: async () => [],
    })
    different.dispose()
    const back = bindFileSystemAdapter(model, adapter)
    const currentRequest = back.requestResync()
    obsolete.reject(new Error('Obsolete recovery'))
    await previousRequest
    expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
    expect(back.requestResync()).toBe(currentRequest)
    snapshot.set({ revision: 1, entries: [], loadedDirectoryPaths: new Set(['']) })
    current.resolve()
    await currentRequest
    expect(model.index.revision).toBe(1)
    expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
    back.dispose()
  })

  it('applies a recovered snapshot published while no view is bound', async () => {
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>(undefined)
    const recovery = Promise.withResolvers<void>()
    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, {
      listFiles: async () => [],
      indexed: {
        snapshot,
        subscribePatches: () => () => {},
        requestResync: () => recovery.promise,
      },
    })
    const pending = bound.requestResync()
    bound.dispose()
    snapshot.set({
      revision: 1,
      entries: [{ path: 'recovered.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['']),
    })
    recovery.resolve()
    await pending
    expect(model.index.hasPath('recovered.ts')).toBe(true)
    expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
  })

  it('acknowledges indexed move items across different patch groupings', () => {
    const model = new FileTreeModel({ paths: ['a.ts', 'b.ts', 'c.ts', 'dest/'] })
    const moves = ['a.ts', 'b.ts', 'c.ts'].map((from) => ({
      from,
      to: `dest/${from}`,
      entryKind: 'file' as const,
    }))
    const edits = moves.map((move): OptimisticTreeMutation => ({ kind: 'move', moves: [move] }))
    model.select('a.ts', 'replace', 'keyboard')
    const operationId = model.beginOptimistic(edits)
    model.applyPatch({
      kind: 'move',
      moves: moves.slice(0, 2),
      baseRevision: 0,
      nextRevision: 1,
      operationId,
    })
    expect(model.index.getPendingOptimistic()[0]?.confirmedCount).toBe(2)
    model.applyPatch({
      kind: 'batch',
      mutations: [{ kind: 'move', moves: moves.slice(2) }],
      baseRevision: 1,
      nextRevision: 2,
      operationId,
    })
    model.applyPatch({
      kind: 'move',
      moves: [{ from: 'dest/a.ts', to: 'a.ts', entryKind: 'file' }],
      baseRevision: 2,
      nextRevision: 3,
    })
    expect(model.finishOptimistic(operationId, [{ kind: 'move', moves }], true)).toBe(true)
    expect(model.getSelectedPaths()).toEqual(['a.ts'])
    expect(model.getSnapshot().focusedPath).toBe('a.ts')
    expect(model.index.hasPath('a.ts')).toBe(true)
    expect(model.index.hasPath('dest/a.ts')).toBe(false)
  })

  it('keeps an external lazy move authoritative after a tagged confirmation', async () => {
    const fixture = createLazyFilterInvalidationFixture(['open.ts'])
    const model = new FileTreeModel()
    const binding = bindFileSystemAdapter(model, fixture.adapter)
    const move = {
      kind: 'move',
      moves: [{ from: 'open.ts', to: 'renamed.ts', entryKind: 'file' }],
    } satisfies OptimisticTreeMutation
    model.select('open.ts', 'replace', 'keyboard')
    const operationId = model.beginOptimistic([move])
    const confirmation = {
      directories: [],
      reset: false,
      operations: [{ kind: 'move', from: 'open.ts', to: 'renamed.ts' }],
      operationId,
    } satisfies LazyInvalidationEvent
    fixture.emitInvalidation({ ...confirmation, operationId: undefined })
    expect(model.index.getPendingOptimistic()[0]?.confirmedCount).toBe(0)
    fixture.emitInvalidation({ ...confirmation, operationId: 'another-operation' })
    expect(model.index.getPendingOptimistic()[0]?.confirmedCount).toBe(0)
    fixture.emitInvalidation(confirmation)
    fixture.emitInvalidation({
      directories: [],
      reset: false,
      operations: [{ kind: 'move', from: 'renamed.ts', to: 'open.ts' }],
    })
    expect(model.finishOptimistic(operationId, [move], true)).toBe(true)
    expect(model.getSelectedPaths()).toEqual(['open.ts'])
    expect(model.getSnapshot().focusedPath).toBe('open.ts')
    expect(model.index.hasPath('open.ts')).toBe(true)
    expect(model.index.hasPath('renamed.ts')).toBe(false)
    binding.dispose()
  })

  it('preserves focus and selection when a snapshot confirms a rename', () => {
    const model = new FileTreeModel({ paths: ['old.ts'] })
    model.select('old.ts', 'replace', 'keyboard')
    const move = {
      kind: 'move',
      moves: [{ from: 'old.ts', to: 'new.ts', entryKind: 'file' }],
    } as const
    const operation = model.beginOptimistic([move])
    model.replaceSnapshot({
      revision: 1,
      entries: [{ path: 'new.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['']),
      changes: [{ ...move, operationId: operation, baseRevision: 0, nextRevision: 1 }],
    })
    model.finishOptimistic(operation, [move], true)
    expect(model.getSelectedPaths()).toEqual(['new.ts'])
    expect(model.getSnapshot().focusedPath).toBe('new.ts')
  })

  it('publishes the first delayed indexed edit with its confirmation', () => {
    const paths = new Set(['a.ts', 'untouched.ts'])
    const source = createIndexedTreeSource(
      (revision) => ({
        revision,
        entries: Array.from(paths, (path) => ({ path, kind: 'file' })),
        loadedDirectoryPaths: new Set(['']),
      }),
      { delayed: true },
    )
    const model = new FileTreeModel({ paths: ['a.ts'] })
    const binding = bindFileSystemAdapter(model, {
      indexed: source.indexed,
      listFiles: async () => Array.from(paths),
    })
    try {
      expect(source.indexed.snapshot.getSnapshot()).toBeUndefined()
      model.select('a.ts', 'replace', 'keyboard')
      const move = {
        kind: 'move',
        moves: [{ from: 'a.ts', to: 'b.ts', entryKind: 'file' }],
      } as const
      const id = model.beginOptimistic([move])
      expect(
        source.commit(
          [move],
          (mutation) => {
            paths.delete('a.ts')
            paths.add('b.ts')
            return mutation
          },
          { operationId: id },
        ),
      ).toEqual({ status: 'completed' })
      model.finishOptimistic(id, [move], true)

      expect(model.index.hasPath('a.ts')).toBe(false)
      expect(model.index.hasPath('b.ts')).toBe(true)
      expect(model.index.hasPath('untouched.ts')).toBe(true)
      expect(model.getSelectedPaths()).toEqual(['b.ts'])
      expect(model.getSnapshot().focusedPath).toBe('b.ts')
    } finally {
      binding.dispose()
    }
  })

  it('retries publication without losing a delayed indexed edit', async () => {
    let path = 'a.ts'
    let unavailable = true
    const source = createIndexedTreeSource(
      (revision) => {
        if (unavailable) throw new Error('Snapshot unavailable')
        return { revision, entries: [{ path, kind: 'file' }], loadedDirectoryPaths: new Set(['']) }
      },
      { delayed: true },
    )
    const model = new FileTreeModel({ paths: ['a.ts'] })
    const binding = bindFileSystemAdapter(model, {
      indexed: source.indexed,
      listFiles: async () => [path],
    })
    try {
      model.select('a.ts', 'replace', 'keyboard')
      const move = {
        kind: 'move',
        moves: [{ from: 'a.ts', to: 'b.ts', entryKind: 'file' }],
      } as const
      const id = model.beginOptimistic([move])
      expect(
        source.commit(
          [move],
          (mutation) => {
            path = 'b.ts'
            return mutation
          },
          { operationId: id },
        ),
      ).toEqual({ status: 'completed' })
      model.finishOptimistic(id, [move], true)
      await binding.requestResync()

      expect(model.index.revision).toBe(0)
      expect(source.indexed.snapshot.getSnapshot()).toBeUndefined()
      expect(model.getSnapshot().rows).toContainEqual(
        expect.objectContaining({ message: 'Snapshot unavailable' }),
      )

      path = 'c.ts'
      source.publishEdits([
        { kind: 'move', moves: [{ from: 'b.ts', to: 'c.ts', entryKind: 'file' }] },
      ])
      await binding.requestResync()
      expect(model.index.revision).toBe(0)

      unavailable = false
      await binding.requestResync()
      expect(model.index.revision).toBe(2)
      expect(model.index.hasPath('a.ts')).toBe(false)
      expect(model.index.hasPath('b.ts')).toBe(false)
      expect(model.index.hasPath('c.ts')).toBe(true)
      expect(model.getSelectedPaths()).toEqual(['c.ts'])
      expect(model.getSnapshot().focusedPath).toBe('c.ts')
    } finally {
      binding.dispose()
    }
  })

  it('shares recovery across models bound to the same delayed source', async () => {
    let path = 'a.ts'
    let builds = 0
    const source = createIndexedTreeSource(
      (revision) => {
        builds += 1
        if (builds === 1 || builds === 3) throw new Error('Snapshot unavailable')
        return { revision, entries: [{ path, kind: 'file' }], loadedDirectoryPaths: new Set(['']) }
      },
      { delayed: true },
    )
    const adapter = { indexed: source.indexed, listFiles: async () => [path] }
    const models = [new FileTreeModel({ paths: ['a.ts'] }), new FileTreeModel({ paths: ['a.ts'] })]
    const bindings = models.map((model) => bindFileSystemAdapter(model, adapter))

    try {
      const first = models[0]!
      first.select('a.ts', 'replace', 'keyboard')
      const move = {
        kind: 'move',
        moves: [{ from: 'a.ts', to: 'b.ts', entryKind: 'file' }],
      } as const
      const id = first.beginOptimistic([move])
      expect(
        source.commit(
          [move],
          (mutation) => {
            path = 'b.ts'
            return mutation
          },
          { operationId: id },
        ),
      ).toEqual({ status: 'completed' })
      first.finishOptimistic(id, [move], true)
      await Promise.all(bindings.map((binding) => binding.requestResync()))

      expect(builds).toBe(2)
      for (const model of models) {
        expect(model.index.revision).toBe(1)
        expect(model.index.hasPath('b.ts')).toBe(true)
        expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
      }
      expect(first.getSelectedPaths()).toEqual(['b.ts'])
    } finally {
      for (const binding of bindings) binding.dispose()
    }
  })

  it('starts a fresh recovery for a request made after snapshot delivery', async () => {
    let builds = 0
    const source = createIndexedTreeSource(
      (revision) => {
        builds += 1
        return { revision, entries: [], loadedDirectoryPaths: new Set(['']) }
      },
      { delayed: true },
    )
    const adapter = { indexed: source.indexed, listFiles: async () => [] }
    const modelA = new FileTreeModel()
    const modelB = new FileTreeModel()
    const bindingA = bindFileSystemAdapter(modelA, adapter)
    const bindingB = bindFileSystemAdapter(modelB, adapter)
    try {
      const first = bindingA.requestResync()
      await Promise.resolve()
      expect(modelB.index.revision).toBe(1)

      const second = bindingB.requestResync()
      await Promise.all([first, second])
      expect(builds).toBe(2)
      expect(modelB.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
    } finally {
      bindingA.dispose()
      bindingB.dispose()
    }
  })

  it('keeps receiving edit confirmations while the last view is unmounted', () => {
    const paths = new Set(['a.ts'])
    const source = createIndexedTreeSource((revision) => ({
      revision,
      entries: Array.from(paths, (path) => ({ path, kind: 'file' })),
      loadedDirectoryPaths: new Set(['']),
    }))
    const adapter = { indexed: source.indexed, listFiles: async () => Array.from(paths) }
    const model = new FileTreeModel()
    const binding = bindFileSystemAdapter(model, adapter)
    const move = { kind: 'move', moves: [{ from: 'a.ts', to: 'b.ts', entryKind: 'file' }] } as const
    model.select('a.ts', 'replace', 'keyboard')
    const operationId = model.beginOptimistic([move])
    binding.dispose()

    paths.delete('a.ts')
    paths.add('b.ts')
    source.publishEdits([move], { operationId })
    const remounted = bindFileSystemAdapter(model, adapter)
    paths.delete('b.ts')
    paths.add('c.ts')
    source.publishEdits([
      { kind: 'move', moves: [{ from: 'b.ts', to: 'c.ts', entryKind: 'file' }] },
    ])
    remounted.dispose()
    model.finishOptimistic(operationId, [move], true)

    expect(model.index.hasPath('b.ts')).toBe(false)
    expect(model.index.hasPath('c.ts')).toBe(true)
    expect(model.getSelectedPaths()).toEqual(['c.ts'])
    expect(model.getSnapshot().focusedPath).toBe('c.ts')

    source.publishEdits([{ kind: 'delete', path: 'c.ts' }])
    expect(model.index.hasPath('c.ts')).toBe(true)
  })

  it('replays only unseen ordered transitions from a recovery snapshot', () => {
    const model = new FileTreeModel({ paths: ['a.ts'] })
    const move = { kind: 'move', moves: [{ from: 'a.ts', to: 'b.ts', entryKind: 'file' }] } as const
    model.select('a.ts', 'replace', 'keyboard')
    const operationId = model.beginOptimistic([move])
    const previous = { ...move, operationId, baseRevision: 0, nextRevision: 1 }
    model.applyPatch(previous)
    const snapshot = {
      revision: 2,
      entries: [{ path: 'c.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['']),
      changes: [
        previous,
        {
          kind: 'move',
          moves: [{ from: 'b.ts', to: 'c.ts', entryKind: 'file' }],
          baseRevision: 1,
          nextRevision: 2,
        },
      ],
    } satisfies IndexedTreeSnapshot
    expect(model.replaceSnapshot(snapshot)).toBe(true)
    expect(model.replaceSnapshot(snapshot)).toBe(true)
    model.finishOptimistic(operationId, [move], true)

    expect(model.index.hasPath('b.ts')).toBe(false)
    expect(model.index.hasPath('c.ts')).toBe(true)
    expect(model.getSelectedPaths()).toEqual(['c.ts'])
    expect(model.getSnapshot().focusedPath).toBe('c.ts')
  })

  it('restores provisional move state on the surviving source', () => {
    const model = new FileTreeModel({ paths: ['folder/child.ts'] })
    const move = {
      kind: 'move',
      moves: [{ from: 'folder', to: 'temporary', entryKind: 'directory' }],
    } as const
    const operation = model.beginOptimistic([move])
    model.setExpanded('temporary', true)
    model.select('temporary/child.ts', 'replace', 'keyboard')
    model.setDraft({ mode: 'create', kind: 'file', parent: 'temporary', text: '' })
    model.finishOptimistic(operation, [], true)

    expect(model.getSelectedPaths()).toEqual(['folder/child.ts'])
    expect(model.getSnapshot().focusedPath).toBe('folder/child.ts')
    expect(model.getSnapshot().expanded).toEqual(new Set(['folder']))
    expect(model.getSnapshot().draft).toEqual({
      mode: 'create',
      kind: 'file',
      parent: 'folder',
      text: '',
    })
  })

  it('keeps unrelated collapsed folders closed after a delete', () => {
    const model = new FileTreeModel({
      paths: ['closed/sub/child.ts', 'remove/child.ts'],
      initialExpanded: ['closed', 'closed/sub', 'remove'],
    })
    model.setExpanded('closed', false)
    model.applyPatch({ kind: 'delete', path: 'remove', baseRevision: 0, nextRevision: 1 })
    expect(model.getExpandedPaths()).toEqual(['closed/sub'])
    expect(
      model.getSnapshot().rows.some((row) => row.type === 'entry' && row.path === 'closed/sub'),
    ).toBe(false)
  })

  it('keeps two batches on the same path independent through matching and unrelated patches', () => {
    const index = FileTreeIndex.fromPaths(['same.ts'], { revision: 1 })
    const first = index.beginOptimistic([{ kind: 'delete', path: 'same.ts' }])
    const second = index.beginOptimistic([{ kind: 'create', path: 'same.ts', entryKind: 'file' }])
    index.applyPatch({ kind: 'delete', baseRevision: 1, nextRevision: 2, path: 'same.ts' })
    index.replaceSnapshot({ revision: 3, entries: [], loadedDirectoryPaths: new Set(['']) })
    expect(index.getPendingOptimistic().map(({ id }) => id)).toEqual([first, second])
    index.finishOptimistic(first)
    expect(index.hasPath('same.ts')).toBe(true)
    expect(index.getPendingOptimistic().map(({ id }) => id)).toEqual([second])
    index.finishOptimistic(second)
    expect(index.hasPath('same.ts')).toBe(false)
  })

  it('bounds projections when the bound adapter confirms 500 items alongside a pending edit', () => {
    const entries = new Set(Array.from({ length: 500 }, (_, i) => `item-${i}.ts`))
    const source = createIndexedTreeSource((revision) => ({
      revision,
      entries: Array.from(entries, (path) => ({ path, kind: 'file' })),
      loadedDirectoryPaths: new Set(['']),
    }))
    const model = new FileTreeModel()
    const binding = bindFileSystemAdapter(model, {
      indexed: source.indexed,
      listFiles: async () => [],
    })
    const other = model.beginOptimistic([{ kind: 'create', path: 'draft.ts', entryKind: 'file' }])
    model.selectAll()
    const projections = new Set<readonly unknown[]>()
    const unsubscribe = model.subscribe(() => projections.add(model.index.getChildren('')))
    try {
      const paths = Array.from(entries)
      const edits = paths.map((path) => ({ kind: 'delete', path }) as const)
      const operationId = model.beginOptimistic(edits)
      const result = source.commit(
        paths,
        (path) => {
          entries.delete(path)
          return { kind: 'delete', path }
        },
        { operationId },
      )
      expect(result).toEqual({ status: 'completed' })
      expect(model.finishOptimistic(operationId, edits, true)).toBe(true)
      expect(projections.size).toBeLessThanOrEqual(3)
      expect(model.index.revision).toBe(2)
      expect(model.getSelectedPaths()).toEqual(['draft.ts'])
      expect(model.index.getPendingOptimistic().map(({ id }) => id)).toEqual([other])

      model.setFocusedPath('draft.ts')
      model.finishOptimistic(other, [], true)
      expect(model.getSnapshot().focusedPath).toBeUndefined()
      expect(model.getSelectedPaths()).toEqual([])
      expect(model.index.getChildren('')).toEqual([])
    } finally {
      unsubscribe()
      binding.dispose()
    }
  })

  it('rebases expansion, create draft, selection anchor and focus in confirmed operation order', () => {
    const model = new FileTreeModel({
      paths: ['old/retired.ts', 'source/sub/a.ts', 'source/sub/b.ts', 'source/sub/c.ts'],
      initialExpanded: ['old', 'source', 'source/sub'],
      compactFolders: false,
    })
    model.select('source/sub/a.ts', 'replace', 'keyboard')
    model.setDraft({ mode: 'create', parent: 'source/sub', kind: 'file', text: '' })
    const snapshots = new Set<ReturnType<typeof model.getSnapshot>>()
    const unsubscribe = model.subscribe(() => snapshots.add(model.getSnapshot()))
    model.applyPatch({
      kind: 'batch',
      baseRevision: 0,
      nextRevision: 1,
      mutations: [
        { kind: 'delete', path: 'old' },
        { kind: 'move', moves: [{ from: 'source', to: 'old', entryKind: 'directory' }] },
      ],
    })
    unsubscribe()
    expect(snapshots.size).toBe(1)
    expect(model.getExpandedPaths()).toEqual(['old', 'old/sub'])
    expect(model.getSelectedPaths()).toEqual(['old/sub/a.ts'])
    expect(model.getSnapshot().focusedPath).toBe('old/sub/a.ts')
    expect(model.getSnapshot().draft).toEqual({
      mode: 'create',
      parent: 'old/sub',
      kind: 'file',
      text: '',
    })
    model.select('old/sub/c.ts', 'range', 'keyboard')
    expect(model.getSelectedPaths()).toEqual(['old/sub/a.ts', 'old/sub/b.ts', 'old/sub/c.ts'])

    model.applyLazyInvalidation(
      {
        reset: false,
        directories: [],
        operations: [{ kind: 'remove', path: 'old' }],
      },
      undefined,
    )
    expect(model.getExpandedPaths()).toEqual([])
    expect(model.getSelectedPaths()).toEqual([])
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSnapshot().draft).toBeUndefined()
  })

  it('prepares deterministic sorted trees, preserves empty directories, and remounts in O(1)', () => {
    const prepared = prepareFileTreeInput([
      'src/z.ts',
      'src/a.ts',
      'empty-dir/',
      'README.md',
      'src/components/Button.tsx',
    ])

    expect(prepared.entryCount).toBe(7)
    expect(prepared.childrenByDir.get('')?.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'directory:empty-dir',
      'directory:src',
      'file:README.md',
    ])
    expect(prepared.childrenByDir.get('empty-dir')).toEqual([])

    const modelA = new FileTreeModel({ preparedInput: prepared, initialExpanded: ['src'] })
    const modelB = new FileTreeModel({ preparedInput: prepared, initialExpanded: ['src'] })
    expect(modelA.getSnapshot().rows.map((r) => r.key)).toEqual(
      modelB.getSnapshot().rows.map((r) => r.key),
    )
  })

  it('applies ordered indexed patches, detects revision gaps/resets, and isolates optimistic rollbacks', () => {
    const index = FileTreeIndex.fromSnapshot({
      revision: 1,
      entries: [
        { path: 'src', kind: 'directory' },
        { path: 'src/index.ts', kind: 'file' },
      ],
      loadedDirectoryPaths: new Set(['', 'src']),
    })

    // Apply an optimistic create alongside a concurrent confirmed server patch.
    const draftId = index.beginOptimistic([{ kind: 'create', path: 'draft.ts', entryKind: 'file' }])
    expect(index.hasPath('draft.ts')).toBe(true)

    const patchResult = index.applyPatch({
      kind: 'create',
      baseRevision: 1,
      nextRevision: 2,
      path: 'src/server.ts',
      entryKind: 'file',
    })
    expect(patchResult).toEqual({ status: 'applied', revision: 2 })
    expect(index.getPendingOptimistic()).toHaveLength(1)

    // Roll back the failed optimistic mutation: confirmed server.ts MUST survive.
    index.finishOptimistic(draftId)
    expect(index.hasPath('draft.ts')).toBe(false)
    expect(index.hasPath('src/server.ts')).toBe(true)

    const noteId = index.beginOptimistic([{ kind: 'create', path: 'notes.md', entryKind: 'file' }])
    expect(index.getPendingOptimistic()).toHaveLength(1)
    index.applyPatch({
      kind: 'create',
      baseRevision: 2,
      nextRevision: 3,
      path: 'notes.md',
      entryKind: 'file',
    })
    expect(index.getPendingOptimistic()).toHaveLength(1)
    index.finishOptimistic(noteId)
    expect(index.getPendingOptimistic()).toHaveLength(0)
    expect(index.hasPath('notes.md')).toBe(true)

    // Out-of-order revision gap and reset both demand resync.
    expect(
      index.applyPatch({
        kind: 'delete',
        baseRevision: 99,
        nextRevision: 100,
        path: 'notes.md',
      }),
    ).toEqual({ status: 'resync-required', reason: 'revision-gap' })
    expect(index.applyPatch({ kind: 'reset', nextRevision: 101 })).toEqual({
      status: 'resync-required',
      reason: 'reset',
    })
  })

  it('compacts single-child folder chains and uncompacts when renaming or creating inside', () => {
    const index = FileTreeIndex.fromPaths(['src/features/editor/App.tsx', 'README.md'])
    const expanded = new Set(['src', 'src/features', 'src/features/editor'])

    const compacted = computeVisibleRows(index, expanded)
    const first = compacted[0] as TreeEntryRow
    expect(first.name).toBe('src/features/editor')
    expect(first.segments?.map((s) => s.path)).toEqual([
      'src',
      'src/features',
      'src/features/editor',
    ])

    // Renaming middle segment pauses compaction before that segment.
    const duringRename = computeVisibleRows(index, expanded, {
      mode: 'rename',
      path: 'src/features',
      text: 'features',
    })
    const entryNames = duringRename
      .filter((r): r is TreeEntryRow => r.type === 'entry')
      .map((r) => `${r.name}${r.editing ? '*' : ''}`)
    expect(entryNames).toEqual(['src', 'features*', 'editor', 'App.tsx', 'README.md'])
  })

  it('filters matching files, keeps ancestor context muted, and excludes ignored directories', () => {
    const index = FileTreeIndex.fromPaths([
      'src/App.tsx',
      'node_modules/pkg/App.tsx',
      'docs/guide.md',
    ])
    const git: FileTreeGitState = {
      statusByPath: new Map([['src/App.tsx', 'modified']]),
      directoriesWithChanges: new Set(['src']),
      ignoredDirectories: new Set(['node_modules']),
    }

    const rows = computeVisibleRows(index, new Set(), undefined, { filter: 'app', git })
    const entries = rows.filter((r): r is TreeEntryRow => r.type === 'entry')
    expect(entries.map((e) => e.path)).toEqual(['src', 'src/App.tsx'])
    expect(entries[0]?.contextOnly).toBe(true)
    expect(entries[1]?.contextOnly).toBeUndefined()
    expect(entries[1]?.gitStatus).toBe('modified')
    expect(entries[0]?.hasChangedDescendant).toBe(true)
  })

  it('computes sticky ancestors and boundary push-up offset smoothly', () => {
    const index = FileTreeIndex.fromPaths([
      'alpha/a1.ts',
      'alpha/a2.ts',
      'alpha/a3.ts',
      'beta/b1.ts',
    ])
    const projection = computeTreeProjection(index, new Set(['alpha', 'beta']))
    // Rows: 0:alpha, 1:alpha/a1.ts, 2:alpha/a2.ts, 3:alpha/a3.ts, 4:beta, 5:beta/b1.ts
    const mid = computeStickyAncestors(projection, 26, 26, 3)
    expect(mid.rows.map((r) => r.path)).toEqual(['alpha'])
    expect(mid.pushUpPx).toBe(0)

    // At scrollTop = 90 (firstIndex = 3 -> alpha/a3.ts), boundaryIndex = 4 (beta) starts at 4*26 - 90 = 14px (< 26px).
    const pushing = computeStickyAncestors(projection, 90, 26, 3)
    expect(pushing.rows.map((r) => r.path)).toEqual(['alpha'])
    expect(pushing.pushUpPx).toBe(12)
  })

  it('assigns contiguous multi-select pill edges and supports keyboard navigation', () => {
    const model = new FileTreeModel({
      paths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
    })
    model.select('a.ts', 'replace', 'pointer')
    model.select('c.ts', 'range', 'pointer')

    const snap = model.getSnapshot()
    expect(
      snap.projection.rows.map((_r, idx) =>
        computeRowSelectionEdge(snap.projection.rows, idx, snap.selected),
      ),
    ).toEqual(['start', 'middle', 'end', undefined])

    expect(navigateTree(snap.projection, 'a.ts', 'ArrowDown')).toEqual({ focus: 'b.ts' })
    expect(navigateTree(snap.projection, 'c.ts', 'End')).toEqual({ focus: 'd.ts' })
    expect(navigateTree(snap.projection, 'c.ts', 'Home')).toEqual({ focus: 'a.ts' })
  })

  it('binds indexed adapter patches, triggers resync on revision gap, and binds lazy retry/invalidation', async () => {
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>({
      revision: 1,
      entries: [{ path: 'src/index.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['', 'src']),
    })
    const patchListeners = new Set<(patch: IndexedTreePatch) => void>()
    const requestResync = vi.fn(async () => {
      snapshot.set({
        revision: 5,
        entries: [{ path: 'src/resynced.ts', kind: 'file' }],
        loadedDirectoryPaths: new Set(['', 'src']),
      })
    })

    const indexedAdapter = createTestFileSystemAdapter({
      workspaceId: 'test-indexed',
      indexed: {
        snapshot,
        subscribePatches(listener) {
          patchListeners.add(listener)
          return () => patchListeners.delete(listener)
        },
        requestResync,
      },
    })

    const indexedModel = new FileTreeModel()
    const boundIndexed = bindFileSystemAdapter(indexedModel, indexedAdapter)
    expect(indexedModel.index.hasPath('src/index.ts')).toBe(true)

    for (const listener of patchListeners) {
      listener({
        kind: 'create',
        baseRevision: 4,
        nextRevision: 5,
        path: 'gap.ts',
        entryKind: 'file',
      })
    }
    expect(requestResync).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(indexedModel.index.hasPath('src/resynced.ts')).toBe(true)
    boundIndexed.dispose()

    // Lazy adapter error -> retry -> loaded + invalidation
    const rootDir = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'broken', kind: 'directory' }],
    })
    const brokenDir = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let attempts = 0

    const lazyAdapter = createTestFileSystemAdapter({
      workspaceId: 'test-lazy',
      lazy: {
        getDirectoryState: (dir) => (dir === '' ? rootDir : brokenDir),
        async loadDirectory(dir) {
          if (dir !== 'broken') return
          attempts += 1
          if (attempts === 1) {
            brokenDir.set({ status: 'error', message: 'Permission denied', retryable: true })
          } else {
            brokenDir.set({ status: 'loaded', entries: [{ name: 'ok.ts', kind: 'file' }] })
          }
        },
        subscribeInvalidation(listener) {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const lazyModel = new FileTreeModel({ initialExpanded: ['broken'] })
    const boundLazy = bindFileSystemAdapter(lazyModel, lazyAdapter)
    await boundLazy.ensureDirectoryLoaded('broken')
    expect(lazyModel.getSnapshot().rows.some((r) => r.type === 'error' && r.retryable)).toBe(true)

    await boundLazy.ensureDirectoryLoaded('broken', { force: true })
    expect(lazyModel.index.hasPath('broken/ok.ts')).toBe(true)
    boundLazy.dispose()
  })

  it('handles path helpers, compound extension splits, rename selection, and move validation', () => {
    expect(splitFilename('App.test.tsx')).toEqual({ stem: 'App', ext: '.test.tsx' })
    expect(splitFilename('index.d.ts')).toEqual({ stem: 'index', ext: '.d.ts' })
    expect(splitFilename('.gitignore')).toEqual({ stem: '.gitignore', ext: '' })
    expect(renameSelection('App.tsx')).toEqual([0, 3])
    expect(validateEntryName('a/b', new Set())).toBe('slash')
    expect(validateEntryName('a\\b', new Set())).toBeUndefined()
    expect(validateEntryName('a\0b', new Set())).toBe('dot')
    expect(validateEntryName('..', new Set())).toBe('dot')
    expect(validateEntryName('App.tsx', new Set(['App.tsx']))).toBe('duplicate')
    expect(validateEntryName('App.tsx', new Set(['App.tsx']), 'App.tsx')).toBeUndefined()
    expect(topLevelPaths(['a', 'a/b', 'c'])).toEqual(['a', 'c'])
    expect(canMoveInto(['src'], 'src/nested')).toBe(false)
    expect(canMoveInto(['src/a.ts'], 'src')).toBe(false)
    expect(canMoveInto(['src/a.ts'], 'lib')).toBe(true)
  })

  it('preserves optimistic writes under unloaded directories across unrelated patches', () => {
    const index = FileTreeIndex.fromSnapshot({
      revision: 1,
      entries: [{ path: 'remote', kind: 'directory' }],
      loadedDirectoryPaths: new Set(['']),
    })
    index.beginOptimistic([{ kind: 'create', path: 'remote/new.ts', entryKind: 'file' }])
    expect(index.hasPath('remote/new.ts')).toBe(true)

    // Unrelated patch adding README.md must NOT discard pending remote/new.ts.
    const res = index.applyPatch({
      kind: 'create',
      baseRevision: 1,
      nextRevision: 2,
      path: 'README.md',
      entryKind: 'file',
    })
    expect(res).toEqual({ status: 'applied', revision: 2 })
    expect(index.hasPath('README.md')).toBe(true)
    expect(index.hasPath('remote/new.ts')).toBe(true)
    expect(index.getPendingOptimistic()).toHaveLength(1)
  })

  it('projects retryable root lazy error, reloads invalidated collapsed dirs, and prunes dir->file descendants', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'error',
      message: 'Root offline',
      retryable: true,
    })
    const docsState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'old.md', kind: 'file' }],
    })
    const subState = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    const loadCalls: { readonly dir: string; readonly force?: boolean }[] = []

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'test-lazy-edge',
      lazy: {
        getDirectoryState(dir) {
          if (dir === '') return rootState
          if (dir === 'sub') return subState
          return docsState
        },
        async loadDirectory(dir, options) {
          loadCalls.push({ dir, force: options?.force })
          if (dir === '') {
            rootState.set({
              status: 'loaded',
              entries: [
                { name: 'docs', kind: 'directory' },
                { name: 'sub', kind: 'directory' },
              ],
            })
          } else if (dir === 'docs') {
            docsState.set({ status: 'loaded', entries: [{ name: 'fresh.md', kind: 'file' }] })
          } else if (dir === 'sub') {
            subState.set({ status: 'loading' })
          }
        },
        subscribeInvalidation(listener) {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, adapter)
    // Root error projects a retryable status row at depth 0 (never blank).
    expect(model.getSnapshot().rows).toEqual([
      expect.objectContaining({ type: 'error', directory: '', retryable: true, depth: 0 }),
    ])

    await bound.ensureDirectoryLoaded('', { force: true })
    expect(model.index.hasPath('docs')).toBe(true)

    // Subscribe & begin loading `sub`, then parent refresh replaces `sub` dir with `sub` file.
    await bound.ensureDirectoryLoaded('sub')
    subState.set({ status: 'loaded', entries: [{ name: 'child.ts', kind: 'file' }] })
    expect(model.index.hasPath('sub/child.ts')).toBe(true)

    rootState.set({
      status: 'loaded',
      entries: [
        { name: 'docs', kind: 'directory' },
        { name: 'sub', kind: 'file' },
      ],
    })
    expect(model.index.getKind('sub')).toBe('file')
    expect(model.index.hasPath('sub/child.ts')).toBe(false)

    // A late lazy response for retired `sub` or nested `sub/nested` MUST NOT restore directory state.
    subState.set({ status: 'loaded', entries: [{ name: 'ghost.ts', kind: 'file' }] })
    model.index.setLazyDirectoryState('sub', {
      status: 'loaded',
      entries: [{ name: 'ghost2.ts', kind: 'file' }],
    })
    model.index.setLazyDirectoryState('sub/nested', {
      status: 'loaded',
      entries: [{ name: 'deep.ts', kind: 'file' }],
    })
    expect(model.index.getKind('sub')).toBe('file')
    expect(model.index.hasPath('sub/ghost.ts')).toBe(false)
    expect(model.index.hasPath('sub/ghost2.ts')).toBe(false)
    expect(model.index.hasPath('sub/nested/deep.ts')).toBe(false)

    // Remove `sub` completely from loaded root, then deliver a late response for `sub/nested`: no descendants added.
    rootState.set({
      status: 'loaded',
      entries: [{ name: 'docs', kind: 'directory' }],
    })
    expect(model.index.hasPath('sub')).toBe(false)
    model.index.setLazyDirectoryState('sub/nested', {
      status: 'loaded',
      entries: [{ name: 'deep-removed.ts', kind: 'file' }],
    })
    expect(model.index.hasPath('sub')).toBe(false)
    expect(model.index.hasPath('sub/nested')).toBe(false)
    expect(model.index.hasPath('sub/nested/deep-removed.ts')).toBe(false)

    // Optimistic delete of `docs` must NOT retire `docs` lazy subscription on parent refresh.
    await bound.ensureDirectoryLoaded('docs')
    const deleteId = model.index.beginOptimistic([{ kind: 'delete', path: 'docs' }])
    rootState.set({
      status: 'loaded',
      entries: [
        { name: 'docs', kind: 'directory' },
        { name: 'sub', kind: 'file' },
      ],
    })
    model.index.finishOptimistic(deleteId)
    docsState.set({ status: 'loaded', entries: [{ name: 'after-rollback.md', kind: 'file' }] })
    expect(model.index.hasPath('docs/after-rollback.md')).toBe(true)

    // Invalidate collapsed `docs` while adapter still reports `loaded`; expanding it must force reload.
    for (const listener of invListeners) {
      listener({ directories: ['docs'], reset: false, operations: [] })
    }
    await bound.ensureDirectoryLoaded('docs')
    expect(loadCalls).toContainEqual({ dir: 'docs', force: true })
    expect(model.index.hasPath('docs/fresh.md')).toBe(true)
    bound.dispose()
  })

  it('collapses a compact chain after opening just its first folder', () => {
    const model = new FileTreeModel({ paths: ['src/deep/file.ts'] })
    const navigate = (key: TreeNavigationKey) =>
      navigateTree(model.getSnapshot().projection, 'src', key)

    expect(navigate('ArrowRight')).toEqual({ expand: 'src' })
    model.setExpanded('src', true)
    expect(navigate('ArrowRight')).toEqual({ expand: 'src/deep' })
    expect(navigate('ArrowLeft')).toEqual({ collapse: 'src', focus: 'src' })
    model.setExpanded('src', false)
    expect(navigate('ArrowLeft')).toEqual({})
  })

  it('transfers focus to the root segment when collapsing an expanded compacted folder chain', () => {
    const model = new FileTreeModel({
      paths: ['a/b/file.ts'],
      initialExpanded: ['a', 'a/b'],
    })
    model.select('a/b', 'replace', 'keyboard')
    const action = navigateTree(model.getSnapshot().projection, 'a/b', 'ArrowLeft')
    expect(action).toEqual({ collapse: 'a', focus: 'a' })
    model.setExpanded('a', false)
    expect(model.getSnapshot().focusedPath).toBe('a')
  })

  it('lazily subscribes and loads confirmed directories expanded programmatically without refetching pre-seeded dirs', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [
        { name: 'guide', kind: 'directory' },
        { name: 'seeded', kind: 'directory' },
      ],
    })
    const guideState = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const lateState = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const seededState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'auto.ts', kind: 'file' }],
    })
    const loaded: string[] = []
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let includeLateInRoot = false

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'test-lazy-auto-expand',
      lazy: {
        getDirectoryState(dir) {
          if (dir === '') return rootState
          if (dir === 'seeded') return seededState
          if (dir === 'late') return lateState
          return guideState
        },
        async loadDirectory(dir) {
          loaded.push(dir)
          if (dir === '') {
            const entries: { readonly name: string; readonly kind: 'directory' }[] = [
              { name: 'guide', kind: 'directory' },
              { name: 'seeded', kind: 'directory' },
            ]
            if (includeLateInRoot) entries.push({ name: 'late', kind: 'directory' })
            rootState.set({ status: 'loaded', entries })
          } else if (dir === 'guide') {
            guideState.set({ status: 'loaded', entries: [{ name: 'readme.md', kind: 'file' }] })
          } else if (dir === 'seeded') {
            seededState.set({ status: 'loaded', entries: [{ name: 'auto.ts', kind: 'file' }] })
          } else if (dir === 'late') {
            lateState.set({ status: 'loaded', entries: [{ name: 'arrived.ts', kind: 'file' }] })
          }
        },
        subscribeInvalidation(listener) {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, adapter)

    // Expanding a confirmed directory programmatically (e.g., rebased after rename) loads it.
    model.setExpanded('guide', true)
    await bound.ensureDirectoryLoaded('guide')
    expect(loaded).toEqual(['guide'])
    expect(model.index.hasPath('guide/readme.md')).toBe(true)

    // Expanding a pre-seeded loaded directory adopts its entries without calling loadDirectory.
    model.setExpanded('seeded', true)
    await Promise.resolve()
    expect(loaded).toEqual(['guide'])
    expect(model.index.hasPath('seeded/auto.ts')).toBe(true)

    // Lazy reset with synchronous root publication force-loads each expanded directory only once.
    loaded.length = 0
    for (const listener of invListeners) {
      listener({ directories: [], reset: true, operations: [] })
    }
    await bound.ensureDirectoryLoaded('')
    expect(loaded).toEqual(['', 'guide', 'seeded'])

    // Root-only invalidation publishing a previously absent expanded directory subscribes and loads it once.
    model.setExpanded('late', true)
    loaded.length = 0
    includeLateInRoot = true
    for (const listener of invListeners) {
      listener({ directories: [''], reset: false, operations: [] })
    }
    await bound.ensureDirectoryLoaded('')
    await bound.ensureDirectoryLoaded('late')
    expect(loaded).toEqual(['', 'late'])
    expect(model.index.hasPath('late/arrived.ts')).toBe(true)

    bound.dispose()
  })

  it('reconciles focusedPath, selected, and rename draft when paths are removed by replacePreparedInput or replaceSnapshot', () => {
    const model = new FileTreeModel({ paths: ['remove.ts', 'keep.ts'] })
    model.select('remove.ts', 'replace', 'keyboard')
    model.setDraft({ mode: 'rename', path: 'remove.ts', text: 'remove.ts' })

    model.replacePreparedInput(prepareFileTreeInput(['keep.ts']))
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSelectedPaths()).toEqual([])
    expect(model.getSnapshot().draft).toBeUndefined()

    model.select('keep.ts', 'replace', 'keyboard')
    model.replaceSnapshot({
      revision: 2,
      entries: [{ path: 'other.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['']),
    })
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSelectedPaths()).toEqual([])

    // Indexed move patch rebases selection and focus before reconciling.
    model.replaceSnapshot({
      revision: 3,
      entries: [
        { path: 'src', kind: 'directory' },
        { path: 'src/a.txt', kind: 'file' },
        { path: 'dst', kind: 'directory' },
      ],
      loadedDirectoryPaths: new Set(['', 'src', 'dst']),
    })
    model.select('src/a.txt', 'replace', 'keyboard')
    const moveRes = model.applyPatch({
      kind: 'move',
      baseRevision: 3,
      nextRevision: 4,
      moves: [{ from: '/src/a.txt', to: '/dst/a.txt', entryKind: 'file' }],
    })
    expect(moveRes).toEqual({ status: 'applied', revision: 4 })
    expect(model.getSelectedPaths()).toEqual(['dst/a.txt'])
    expect(model.getSnapshot().focusedPath).toBe('dst/a.txt')

    // Temporary absence via notifyIndexChange (e.g., optimistic delete rollback or lazy reset) preserves state.
    model.select('other.ts', 'replace', 'keyboard')
    model.setDraft({ mode: 'rename', path: 'other.ts', text: 'other.ts' })
    const deleteId = model.index.beginOptimistic([{ kind: 'delete', path: 'other.ts' }])
    model.notifyIndexChange()
    model.index.finishOptimistic(deleteId)
    model.notifyIndexChange()
    expect(model.getSnapshot().focusedPath).toBe('other.ts')
    expect(model.getSelectedPaths()).toEqual(['other.ts'])
    expect(model.getSnapshot().draft).toEqual({
      mode: 'rename',
      path: 'other.ts',
      text: 'other.ts',
    })
  })

  it('filters files inside unopened lazy directories via adapter.listFiles and refreshes on invalidation', async () => {
    const model = new FileTreeModel()
    const fixture = createLazyFilterInvalidationFixture(['open.ts', 'closed/needle.txt'])
    const visiblePaths = () =>
      model
        .getSnapshot()
        .rows.filter((row) => row.type === 'entry')
        .map((row) => row.path)

    const bound = bindFileSystemAdapter(model, fixture.adapter)
    // Filter discovers closed/needle.txt even though "closed" was never opened or loaded.
    model.setFilter('needle')
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['closed', 'closed/needle.txt'])
    expect(model.getEntryKind('closed/needle.txt')).toBe('file')

    // Invalidation while filtering keeps existing filtered rows mounted until listFiles resolves, then reflects updates.
    fixture.setWorkspaceFiles(['open.ts', 'closed/needle.txt', 'closed/needle-two.txt'])
    fixture.emitInvalidation({ directories: ['closed'], reset: false, operations: [] })
    expect(visiblePaths()).toEqual(['closed', 'closed/needle.txt'])
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['closed', 'closed/needle-two.txt', 'closed/needle.txt'])

    // Removal, move, and reset invalidations update cached filter entries immediately before listFiles resolves.
    fixture.setDeferListFiles(true)
    fixture.emitInvalidation({
      directories: ['closed'],
      reset: false,
      operations: [{ kind: 'remove', path: 'closed/needle.txt' }],
    })
    expect(visiblePaths()).toEqual(['closed', 'closed/needle-two.txt'])
    expect(model.getEntryKind('closed/needle.txt')).toBeUndefined()

    fixture.emitInvalidation({
      directories: ['closed'],
      reset: false,
      operations: [{ kind: 'move', from: 'closed/needle-two.txt', to: 'closed/renamed.txt' }],
    })
    expect(visiblePaths()).toEqual([])
    expect(model.getEntryKind('closed/needle-two.txt')).toBeUndefined()
    expect(model.getEntryKind('closed/renamed.txt')).toBe('file')

    fixture.resolvePendingList(['open.ts', 'closed/needle.txt'])
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['closed', 'closed/needle.txt'])

    fixture.emitInvalidation({ directories: [], reset: true, operations: [] })
    expect(visiblePaths()).toEqual([])
    fixture.resolvePendingList(['open.ts', 'closed/needle-two.txt'])
    await Promise.resolve()
    await Promise.resolve()

    fixture.setDeferListFiles(false)

    // If invalidation refresh fails, previously deleted files in collapsed folders are cleared, not kept searchable.
    fixture.setFailListFiles(true)
    fixture.emitInvalidation({
      directories: ['closed'],
      reset: false,
      operations: [{ kind: 'remove', path: 'closed/needle.txt' }],
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual([])

    // Repopulating works again once listFiles succeeds, and dispose clears auxiliary filter paths.
    fixture.setFailListFiles(false)
    fixture.setWorkspaceFiles(['open.ts', 'closed/needle-two.txt'])
    fixture.emitInvalidation({ directories: ['closed'], reset: false, operations: [] })
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['closed', 'closed/needle-two.txt'])

    bound.dispose()
    expect(visiblePaths()).toEqual([])

    // Clearing filter leaves "closed" collapsed.
    model.setFilter('')
    expect(visiblePaths()).toEqual(['closed', 'open.ts'])
  })

  it('preserves unopened renamed directories, hides same-batch move+delete, and keeps empty dir markers under filter invalidation', async () => {
    const model = new FileTreeModel()
    const fixture = createLazyFilterInvalidationFixture([
      'open.ts',
      'closed/needle.txt',
      'closed/needle-empty/',
      'closed/other.txt',
    ])
    const visiblePaths = () =>
      model
        .getSnapshot()
        .rows.filter((row) => row.type === 'entry')
        .map((row) => row.path)

    const bound = bindFileSystemAdapter(model, fixture.adapter)
    model.setFilter('needle')
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['closed', 'closed/needle-empty', 'closed/needle.txt'])
    expect(model.getEntryKind('closed/needle-empty')).toBe('directory')

    // Unrelated removal preserves explicit empty directory trailing slash marker while refresh is pending.
    fixture.setDeferListFiles(true)
    fixture.emitInvalidation({
      directories: ['closed'],
      reset: false,
      operations: [{ kind: 'remove', path: 'closed/other.txt' }],
    })
    expect(model.getEntryKind('closed/needle-empty')).toBe('directory')
    fixture.resolvePendingList(['open.ts', 'closed/needle.txt', 'closed/needle-empty/'])
    await Promise.resolve()
    await Promise.resolve()

    // Same-batch move + delete of destination keeps both source and deleted destination hidden while pending.
    fixture.emitInvalidation({
      directories: ['closed'],
      reset: false,
      operations: [
        { kind: 'move', from: 'closed/needle.txt', to: 'closed/needle-gone.txt' },
        { kind: 'remove', path: 'closed/needle-gone.txt' },
      ],
    })
    expect(visiblePaths()).toEqual(['closed', 'closed/needle-empty'])
    expect(model.getEntryKind('closed/needle.txt')).toBeUndefined()
    expect(model.getEntryKind('closed/needle-gone.txt')).toBeUndefined()
    fixture.resolvePendingList(['open.ts', 'closed/needle.txt'])
    await Promise.resolve()
    await Promise.resolve()

    // Renaming an unopened directory preserves unloaded status so descendants remain visible before and after reload.
    fixture.setRootState({
      status: 'loaded',
      entries: [
        { name: 'open.ts', kind: 'file' },
        { name: 'renamed', kind: 'directory' },
      ],
    })
    fixture.emitInvalidation({
      directories: [''],
      reset: false,
      operations: [{ kind: 'move', from: 'closed', to: 'renamed' }],
    })
    expect(visiblePaths()).toEqual(['renamed', 'renamed/needle.txt'])
    expect(model.index.getDirectoryLoadState('renamed').status).toBe('idle')
    fixture.resolvePendingList(['open.ts', 'renamed/needle.txt'])
    await Promise.resolve()
    await Promise.resolve()
    expect(visiblePaths()).toEqual(['renamed', 'renamed/needle.txt'])

    bound.dispose()
  })

  it('handles delete-then-rename, rename-then-delete, explicit operations, and chained moves through deleted paths', async () => {
    // 1. Delete-then-rename in the same batch (without explicit operations) must not resurrect the deleted child.
    const deleteBeforeRenameIndex = FileTreeIndex.fromPaths(
      ['closed/keep.txt', 'closed/needle.txt'],
      {
        loadedDirectoryPaths: new Set(['', 'closed']),
      },
    )
    deleteBeforeRenameIndex.applyLazyInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'remove', path: 'closed/needle.txt' },
        { kind: 'move', from: 'closed', to: 'renamed' },
      ],
    })
    expect(deleteBeforeRenameIndex.hasPath('renamed/keep.txt')).toBe(true)
    expect(deleteBeforeRenameIndex.hasPath('renamed/needle.txt')).toBe(false)
    expect(deleteBeforeRenameIndex.hasPath('closed/needle.txt')).toBe(false)

    // Also verify delete-then-rename on the filtered lazy bridge clears selection, focus, and rename draft.
    const model = new FileTreeModel()
    const fixture = createLazyFilterInvalidationFixture([
      'open.ts',
      'closed/keep.txt',
      'closed/needle.txt',
    ])
    const bound = bindFileSystemAdapter(model, fixture.adapter)
    model.setFilter('needle')
    await Promise.resolve()
    await Promise.resolve()
    model.select('closed/needle.txt', 'replace', 'keyboard')
    model.setDraft({ mode: 'rename', path: 'closed/needle.txt', text: 'needle.txt' })
    fixture.setDeferListFiles(true)
    fixture.emitInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'remove', path: 'closed/needle.txt' },
        { kind: 'move', from: 'closed', to: 'renamed' },
      ],
    })
    expect(
      model
        .getSnapshot()
        .rows.filter((row) => row.type === 'entry')
        .map((row) => row.path),
    ).toEqual([])
    expect(model.getEntryKind('renamed/needle.txt')).toBeUndefined()
    expect(model.getSelectedPaths()).toEqual([])
    expect(model.getSnapshot().focusedPath).toBeUndefined()
    expect(model.getSnapshot().draft).toBeUndefined()
    fixture.resolvePendingList(['open.ts', 'renamed/keep.txt'])
    await Promise.resolve()
    await Promise.resolve()

    // Delete then move into the same path rebases selection and focus to the surviving entry.
    fixture.emitInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'remove', path: 'closed/keep.txt' },
        { kind: 'move', from: 'open.ts', to: 'closed/keep.txt' },
      ],
    })
    fixture.resolvePendingList(['closed/keep.txt', 'y.txt'])
    await Promise.resolve()
    await Promise.resolve()
    model.select('y.txt', 'replace', 'keyboard')
    model.setDraft({ mode: 'rename', path: 'y.txt', text: 'y.txt' })
    fixture.emitInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'remove', path: 'x.txt' },
        { kind: 'move', from: 'y.txt', to: 'x.txt' },
      ],
    })
    expect(model.getSelectedPaths()).toEqual(['x.txt'])
    expect(model.getSnapshot().focusedPath).toBe('x.txt')
    expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'x.txt', text: 'y.txt' })
    fixture.resolvePendingList(['x.txt'])
    await Promise.resolve()
    await Promise.resolve()
    bound.dispose()

    // 2. A move out of a reused directory preserves the entry at its destination.
    const reusedDirIndex = FileTreeIndex.fromPaths(['closed/needle.txt', 'incoming/needle.txt'], {
      loadedDirectoryPaths: new Set(['', 'closed', 'incoming']),
    })
    reusedDirIndex.applyLazyInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'move', from: 'closed', to: 'renamed' },
        { kind: 'move', from: 'incoming', to: 'closed' },
        { kind: 'remove', path: 'closed/needle.txt' },
      ],
    })
    expect(reusedDirIndex.hasPath('renamed/needle.txt')).toBe(true)
    expect(reusedDirIndex.hasPath('closed/needle.txt')).toBe(false)

    // 3. Rename-then-delete in the same batch must not resurrect the deleted child either.
    const renameBeforeDeleteIndex = FileTreeIndex.fromPaths(
      ['closed/keep.txt', 'closed/needle.txt', 'a.txt', 'd.txt'],
      {
        loadedDirectoryPaths: new Set(['', 'closed']),
      },
    )
    renameBeforeDeleteIndex.applyLazyInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'move', from: 'closed', to: 'renamed' },
        { kind: 'remove', path: 'renamed/needle.txt' },
      ],
    })
    expect(renameBeforeDeleteIndex.hasPath('renamed/keep.txt')).toBe(true)
    expect(renameBeforeDeleteIndex.hasPath('renamed/needle.txt')).toBe(false)
    expect(renameBeforeDeleteIndex.hasPath('closed/needle.txt')).toBe(false)

    // 3. Chained moves through a path that is later reused and deleted preserve the earlier destination.
    renameBeforeDeleteIndex.applyLazyInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'move', from: 'a.txt', to: 'b.txt' },
        { kind: 'move', from: 'b.txt', to: 'c.txt' },
        { kind: 'move', from: 'd.txt', to: 'b.txt' },
        { kind: 'remove', path: 'b.txt' },
      ],
    })
    expect(renameBeforeDeleteIndex.hasPath('c.txt')).toBe(true)
    expect(renameBeforeDeleteIndex.hasPath('b.txt')).toBe(false)
    expect(renameBeforeDeleteIndex.hasPath('a.txt')).toBe(false)
    expect(renameBeforeDeleteIndex.hasPath('d.txt')).toBe(false)

    // 4. Explicit ordered operations preserve exact cross-operation ordering (delete before move into same path).
    const explicitOrderIndex = FileTreeIndex.fromPaths(['x.txt', 'y.txt'], {
      loadedDirectoryPaths: new Set(['']),
    })
    explicitOrderIndex.applyLazyInvalidation({
      directories: [''],
      reset: false,
      operations: [
        { kind: 'remove', path: 'x.txt' },
        { kind: 'move', from: 'y.txt', to: 'x.txt' },
      ],
    })
    expect(explicitOrderIndex.hasPath('x.txt')).toBe(true)
    expect(explicitOrderIndex.hasPath('y.txt')).toBe(false)
  })

  it('reuses TreeProjection by reference across 50 focus/select interactions on a 5,000-node tree with O(1) lookups', () => {
    const paths: string[] = []
    const expanded: string[] = []
    for (let dir = 0; dir < 50; dir += 1) {
      const folder = `pkg-${String(dir).padStart(2, '0')}`
      expanded.push(folder)
      for (let file = 0; file < 100; file += 1) {
        paths.push(`${folder}/file-${String(file).padStart(3, '0')}.ts`)
      }
    }
    const model = new FileTreeModel({ paths, initialExpanded: expanded })
    const initialSnap = model.getSnapshot()
    const initialProjection = initialSnap.projection
    expect(initialProjection.rows.length).toBe(5_050)

    let current: string | undefined = initialProjection.entries[0]?.path
    for (let step = 0; step < 50; step += 1) {
      const action = navigateTree(initialProjection, current, 'ArrowDown')
      expect(action.focus).toBeDefined()
      current = action.focus
      model.setFocusedPath(current, 'keyboard')
      expect(model.getSnapshot().projection).toBe(initialProjection)
      model.select(current!, step % 2 === 0 ? 'replace' : 'toggle', 'keyboard')
      expect(model.getSnapshot().projection).toBe(initialProjection)
    }

    // Sticky ancestors use O(maxCount) Map lookups instead of backward scans.
    const lookupSpy = vi.spyOn(initialProjection.rowIndexByPath, 'get')
    const sticky = computeStickyAncestors(initialProjection, 2_600 * 26, 26, 3)
    expect(sticky.rows).toHaveLength(1)
    expect(lookupSpy.mock.calls.length).toBeLessThanOrEqual(3)
    lookupSpy.mockRestore()

    // rangeBetween preserves exact canonical row.path matching while navigateTree matches compacted segments.
    const compacted = new FileTreeModel({
      paths: ['a/b/c.ts', 'd.ts'],
      initialExpanded: ['a', 'a/b'],
    })
    const compactedProj = compacted.getSnapshot().projection
    expect(navigateTree(compactedProj, 'a', 'ArrowDown')).toEqual({ focus: 'a/b/c.ts' })
    expect(rangeBetween(compactedProj, 'a/b', 'd.ts')).toEqual(['a/b', 'a/b/c.ts', 'd.ts'])
    expect(rangeBetween(compactedProj, 'a', 'd.ts')).toEqual(['d.ts'])
  })

  it('preserves visible loaded rows while a stale or reset lazy directory reloads, while showing loading on initial and error retries', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let resolveLoad: (() => void) | undefined
    let loadCount = 0

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-reload-keep-rows',
      readText: async () => undefined,
      lazy: {
        getDirectoryState: () => rootState,
        loadDirectory: async () => {
          loadCount += 1
          await new Promise<void>((resolve) => {
            resolveLoad = resolve
          })
          if (loadCount === 1) {
            rootState.set({
              status: 'loaded',
              entries: [
                { name: 'alpha.ts', kind: 'file' },
                { name: 'beta.ts', kind: 'file' },
              ],
            })
            return
          }
          if (loadCount === 2) {
            rootState.set({
              status: 'loaded',
              entries: [
                { name: 'alpha.ts', kind: 'file' },
                { name: 'beta.ts', kind: 'file' },
                { name: 'gamma.ts', kind: 'file' },
              ],
            })
            return
          }
          if (loadCount === 3) {
            throw new Error('disk error')
          }
          rootState.set({
            status: 'loaded',
            entries: [{ name: 'recovered.ts', kind: 'file' }],
          })
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel()
    const bound = bindFileSystemAdapter(model, adapter)

    // 1. Initial load from idle transitions to loading until entries arrive.
    const firstLoad = bound.ensureDirectoryLoaded('')
    expect(model.index.getDirectoryLoadState('').status).toBe('loading')
    expect(model.getSnapshot().rows.map((r) => r.type)).toEqual(['loading'])
    resolveLoad?.()
    await firstLoad
    expect(model.index.getDirectoryLoadState('').status).toBe('loaded')
    expect(model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))).toEqual([
      'alpha.ts',
      'beta.ts',
    ])

    // 2. Background reset invalidation on an already-loaded directory keeps existing rows visible while reloading.
    const observedStatuses: string[] = []
    const unsub = model.subscribe(() => {
      observedStatuses.push(model.index.getDirectoryLoadState('').status)
    })
    for (const listener of invListeners) {
      listener({ directories: [], reset: true, operations: [] })
    }
    expect(model.index.getDirectoryLoadState('').status).not.toBe('loading')
    expect(model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))).toEqual([
      'alpha.ts',
      'beta.ts',
    ])
    resolveLoad?.()
    await bound.ensureDirectoryLoaded('')
    unsub()
    expect(observedStatuses).not.toContain('loading')
    expect(model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))).toEqual([
      'alpha.ts',
      'beta.ts',
      'gamma.ts',
    ])

    // 3. Reload failure transitions to error, and retrying from error transitions through loading.
    const failingReload = bound.ensureDirectoryLoaded('', { force: true })
    expect(model.index.getDirectoryLoadState('').status).toBe('loaded')
    resolveLoad?.()
    await failingReload
    expect(model.index.getDirectoryLoadState('').status).toBe('error')

    const retryLoad = bound.ensureDirectoryLoaded('', { force: true })
    expect(model.index.getDirectoryLoadState('').status).toBe('loading')
    resolveLoad?.()
    await retryLoad
    expect(model.index.getDirectoryLoadState('').status).toBe('loaded')
    expect(model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))).toEqual([
      'recovered.ts',
    ])

    bound.dispose()
  })

  it('prunes collapsed subtrees on lazy reset while keeping visible expanded directories and committed operations intact', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [
        { name: 'open', kind: 'directory' },
        { name: 'closed', kind: 'directory' },
      ],
    })
    const openState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [
        { name: 'keep.ts', kind: 'file' },
        { name: 'removed.ts', kind: 'file' },
      ],
    })
    const closedState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'needle-old.txt', kind: 'file' }],
    })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let currentFiles = ['open/keep.ts', 'closed/needle-old.txt']

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-reset-prune-collapsed',
      listFiles: async () => currentFiles.slice(),
      readText: async () => undefined,
      lazy: {
        getDirectoryState: (dir) => {
          if (dir === 'open') return openState
          if (dir === 'closed') return closedState
          return rootState
        },
        loadDirectory: async (dir) => {
          if (dir === '') {
            rootState.set({
              status: 'loaded',
              entries: [
                { name: 'open', kind: 'directory' },
                { name: 'closed', kind: 'directory' },
              ],
            })
            return
          }
          if (dir === 'open') {
            openState.set({ status: 'loaded', entries: [{ name: 'keep.ts', kind: 'file' }] })
          }
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['open', 'closed'] })
    const bound = bindFileSystemAdapter(model, adapter)
    await bound.ensureDirectoryLoaded('')
    await bound.ensureDirectoryLoaded('open')
    await bound.ensureDirectoryLoaded('closed')

    // Collapse "closed", delete open/removed.ts optimistically, and send a reset carrying that committed remove.
    model.setExpanded('closed', false)
    const opId = model.beginOptimistic([{ kind: 'delete', path: 'open/removed.ts' }])
    currentFiles = ['open/keep.ts', 'closed/needle-new.txt']

    for (const listener of invListeners) {
      listener({
        directories: [],
        reset: true,
        operationId: opId,
        operations: [{ kind: 'remove', path: 'open/removed.ts' }],
      })
    }

    // Visible "open/keep.ts" stays rendered, committed removal stays absent, and collapsed "closed/needle-old.txt" is pruned immediately.
    expect(model.index.hasPath('open/keep.ts')).toBe(true)
    expect(model.index.hasPath('open/removed.ts')).toBe(false)
    expect(model.index.hasPath('closed')).toBe(true)
    expect(model.index.hasPath('closed/needle-old.txt')).toBe(false)

    // Filtering shows only the fresh file list entry for the collapsed folder.
    model.setFilter('needle')
    await vi.waitFor(() => {
      const paths = model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))
      expect(paths).toContain('closed/needle-new.txt')
      expect(paths).not.toContain('closed/needle-old.txt')
    })

    bound.dispose()
  })

  it('defers in-flight child retry and deep nested loads until stale ancestors finish and stops if demoted', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'a', kind: 'directory' }],
    })
    const slots = new Map<string, ReturnType<typeof createSubscribable<DirectoryLoadState>>>()
    const getSlot = (dir: string) => {
      if (dir === '') return rootState
      let slot = slots.get(dir)
      if (!slot) {
        slot = createSubscribable<DirectoryLoadState>({ status: 'idle' })
        slots.set(dir, slot)
      }
      return slot
    }
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    const loadedDirs: string[] = []
    let releaseA: (() => void) | undefined
    let releaseRoot: (() => void) | undefined

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-stale-ancestor-demote',
      readText: async () => undefined,
      lazy: {
        getDirectoryState: (dir) => getSlot(dir),
        loadDirectory: async (dir) => {
          loadedDirs.push(dir)
          if (dir === '') {
            await new Promise<void>((resolve) => {
              releaseRoot = resolve
            })
            rootState.set({ status: 'loaded', entries: [{ name: 'a', kind: 'file' }] })
            return
          }
          if (dir === 'a') {
            await new Promise<void>((resolve) => {
              releaseA = resolve
            })
            getSlot('a').set({ status: 'loaded', entries: [{ name: 'b', kind: 'directory' }] })
            return
          }
          getSlot(dir).set({ status: 'loaded', entries: [] })
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['a', 'a/b', 'a/b/c'] })
    const bound = bindFileSystemAdapter(model, adapter)
    await vi.waitFor(() => expect(loadedDirs).toContain('a'))

    // Reset while "a" is in flight and "a/b" & "a/b/c" are unsubscribed; release "a" while root is held open.
    for (const listener of invListeners) {
      listener({ directories: [], reset: true, operations: [] })
    }
    releaseA?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(loadedDirs.filter((d) => d === 'a')).toHaveLength(1)

    const waitC = bound.ensureDirectoryLoaded('a/b/c')
    await Promise.resolve()
    expect(loadedDirs).not.toContain('a/b')

    // Root demotes "a" to a file; neither "a", "a/b", nor "a/b/c" reloads.
    releaseRoot?.()
    await waitC
    await Promise.resolve()
    expect(loadedDirs.filter((d) => d === 'a')).toHaveLength(1)
    expect(loadedDirs).not.toContain('a/b')
    expect(loadedDirs).not.toContain('a/b/c')
    expect(model.index.getConfirmedKind('a')).toBe('file')

    bound.dispose()
  })

  it('reloads moved expanded directories on reset without reusing stale destination cache or flashing loading', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [
        { name: 'from', kind: 'directory' },
        { name: 'from2', kind: 'directory' },
      ],
    })
    const slots = new Map<string, ReturnType<typeof createSubscribable<DirectoryLoadState>>>([
      ['', rootState],
      [
        'from',
        createSubscribable<DirectoryLoadState>({
          status: 'loaded',
          entries: [{ name: 'keep.ts', kind: 'file' }],
        }),
      ],
      [
        'from2',
        createSubscribable<DirectoryLoadState>({
          status: 'loaded',
          entries: [{ name: 'keep2.ts', kind: 'file' }],
        }),
      ],
      // Pre-populated stale destination cache and an idle destination slot.
      [
        'to',
        createSubscribable<DirectoryLoadState>({
          status: 'loaded',
          entries: [{ name: 'stale.ts', kind: 'file' }],
        }),
      ],
      ['toIdle', createSubscribable<DirectoryLoadState>({ status: 'idle' })],
    ])
    const getSlot = (dir: string) => {
      let slot = slots.get(dir)
      if (!slot) {
        slot = createSubscribable<DirectoryLoadState>({ status: 'idle' })
        slots.set(dir, slot)
      }
      return slot
    }
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    const releases = new Map<string, () => void>()
    const loadedDirs: string[] = []

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-reset-move-dest',
      readText: async () => undefined,
      lazy: {
        getDirectoryState: (dir) => getSlot(dir),
        loadDirectory: async (dir) => {
          loadedDirs.push(dir)
          if (dir === '') {
            rootState.set({
              status: 'loaded',
              entries: [
                { name: 'to', kind: 'directory' },
                { name: 'toIdle', kind: 'directory' },
              ],
            })
            return
          }
          await new Promise<void>((resolve) => {
            releases.set(dir, resolve)
          })
          if (dir === 'to') {
            getSlot('to').set({ status: 'loaded', entries: [{ name: 'fresh.ts', kind: 'file' }] })
            return
          }
          if (dir === 'toIdle') {
            getSlot('toIdle').set({
              status: 'loaded',
              entries: [{ name: 'fresh2.ts', kind: 'file' }],
            })
          }
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['from', 'from2'] })
    const bound = bindFileSystemAdapter(model, adapter)
    await bound.ensureDirectoryLoaded('')
    await bound.ensureDirectoryLoaded('from')
    await bound.ensureDirectoryLoaded('from2')

    const seenLoading: string[] = []
    const seenStale: boolean[] = []
    const unsub = model.subscribe(() => {
      for (const row of model.getSnapshot().rows) {
        if (row.type === 'loading') seenLoading.push(row.directory)
        if (row.type === 'entry' && row.path === 'to/stale.ts') seenStale.push(true)
      }
    })

    for (const listener of invListeners) {
      listener({
        directories: [],
        reset: true,
        operations: [
          { kind: 'move', from: 'from', to: 'to' },
          { kind: 'move', from: 'from2', to: 'toIdle' },
        ],
      })
    }

    await vi.waitFor(() => {
      expect(loadedDirs).toContain('to')
      expect(loadedDirs).toContain('toIdle')
    })

    // While reloading, both moved directories keep their retained rows without loading rows or stale.ts.
    expect(seenLoading).toEqual([])
    expect(seenStale).toEqual([])
    expect(model.index.hasPath('to/keep.ts')).toBe(true)
    expect(model.index.hasPath('toIdle/keep2.ts')).toBe(true)

    releases.get('to')?.()
    releases.get('toIdle')?.()
    await vi.waitFor(() => {
      expect(model.index.hasPath('to/fresh.ts')).toBe(true)
      expect(model.index.hasPath('toIdle/fresh2.ts')).toBe(true)
    })
    expect(model.index.hasPath('to/stale.ts')).toBe(false)

    unsub()
    bound.dispose()
  })

  it('replaces stale retained open directory files with fresh listFiles results when filtering', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'open', kind: 'directory' }],
    })
    const openState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'needle-old.ts', kind: 'file' }],
    })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let currentFiles = ['open/needle-old.ts']
    let releaseOpen: (() => void) | undefined
    let failOpen = false

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-filter-open-stale',
      listFiles: async () => currentFiles,
      readText: async () => undefined,
      lazy: {
        getDirectoryState: (dir) => (dir === '' ? rootState : openState),
        loadDirectory: async (dir) => {
          if (dir === '') {
            rootState.set({ status: 'loaded', entries: [{ name: 'open', kind: 'directory' }] })
            return
          }
          await new Promise<void>((resolve) => {
            releaseOpen = resolve
          })
          if (failOpen) throw new Error('reload failed')
          openState.set({ status: 'loaded', entries: [{ name: 'needle-new.ts', kind: 'file' }] })
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['open'] })
    const bound = bindFileSystemAdapter(model, adapter)
    await bound.ensureDirectoryLoaded('')
    await bound.ensureDirectoryLoaded('open')

    model.setFilter('needle')
    await vi.waitFor(() => {
      const paths = model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))
      expect(paths).toContain('open/needle-old.ts')
    })

    currentFiles = ['open/needle-new.ts']
    failOpen = true
    for (const listener of invListeners) {
      listener({ directories: [], reset: true, operations: [] })
    }

    await vi.waitFor(() => {
      const paths = model.getSnapshot().rows.map((r) => (r.type === 'entry' ? r.path : r.type))
      expect(paths).toContain('open/needle-new.ts')
      expect(paths).not.toContain('open/needle-old.ts')
    })
    expect(model.getEntryKind('open/needle-old.ts')).toBeUndefined()
    expect(model.getEntryKind('open/needle-new.ts')).toBe('file')

    // Even after open's directory reload fails, search still excludes the deleted file.
    releaseOpen?.()
    await vi.waitFor(() => {
      expect(model.index.getDirectoryLoadState('open').status).toBe('error')
    })
    const pathsAfterError = model
      .getSnapshot()
      .rows.map((r) => (r.type === 'entry' ? r.path : r.type))
    expect(pathsAfterError).toContain('open/needle-new.ts')
    expect(pathsAfterError).not.toContain('open/needle-old.ts')
    expect(model.getEntryKind('open/needle-old.ts')).toBeUndefined()

    bound.dispose()
  })

  it('moves a filtered replacement file to root as a file when its stale source was cached as a directory', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'open', kind: 'directory' }],
    })
    const openState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'needle-item', kind: 'directory' }],
    })
    const itemState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'nested.ts', kind: 'file' }],
    })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let currentFiles = ['open/needle-item/nested.ts']
    let failOpen = false

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-filter-replace-file-move',
      listFiles: async () => currentFiles,
      readText: async () => undefined,
      lazy: {
        getDirectoryState: (dir) => {
          if (dir === '') return rootState
          if (dir === 'open') return openState
          return itemState
        },
        loadDirectory: async (dir) => {
          if (dir === '') {
            rootState.set({ status: 'loaded', entries: [{ name: 'open', kind: 'directory' }] })
            return
          }
          if (dir === 'open' && failOpen) throw new Error('open reload failed')
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['open'] })
    const bound = bindFileSystemAdapter(model, adapter)
    await bound.ensureDirectoryLoaded('')
    await bound.ensureDirectoryLoaded('open')
    model.setFilter('needle')
    await vi.waitFor(() => {
      expect(model.getEntryKind('open/needle-item')).toBe('directory')
    })

    currentFiles = ['open/needle-item']
    failOpen = true
    for (const listener of invListeners) {
      listener({ directories: [], reset: true, operations: [] })
    }
    await vi.waitFor(() => {
      expect(model.index.getDirectoryLoadState('open').status).toBe('error')
      expect(model.getEntryKind('open/needle-item')).toBe('file')
    })

    // Moving the replacement file optimistically to root renders and resolves it as a file, not a directory.
    const moveId = model.beginOptimistic([
      { kind: 'move', moves: [{ from: 'open/needle-item', to: 'needle-item', entryKind: 'file' }] },
    ])
    expect(model.getEntryKind('needle-item')).toBe('file')
    const movedRow = model
      .getSnapshot()
      .rows.find((row) => row.type === 'entry' && row.path === 'needle-item')
    expect(movedRow?.type === 'entry' ? movedRow.kind : undefined).toBe('file')

    model.finishOptimistic(moveId, [], false)
    bound.dispose()
  })

  it('prunes wide collapsed directories cleanly on reset', () => {
    const index = new FileTreeIndex()
    index.setLazyDirectoryState('', {
      status: 'loaded',
      entries: [{ name: 'wide', kind: 'directory' }],
    })
    const wideEntries = Array.from({ length: 5000 }, (_, i) => ({
      name: `file-${String(i).padStart(4, '0')}.ts`,
      kind: 'file' as const,
    }))
    index.setLazyDirectoryState('wide', { status: 'loaded', entries: wideEntries })
    expect(index.getChildren('wide')).toHaveLength(5000)

    index.applyLazyInvalidation({ directories: [], reset: true, operations: [] }, [], new Set(['']))
    expect(index.getChildren('wide')).toEqual([])
    expect(index.hasPath('wide')).toBe(true)
    expect(index.hasPath('wide/file-0000.ts')).toBe(false)
    expect(index.hasRetainedDirectory('wide')).toBe(false)
    expect(index.hasRetainedDirectory('')).toBe(true)
  })
})
