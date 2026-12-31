import { act, createRef } from 'react'
import type {
  DirectoryLoadState,
  FileSystemAdapter,
  FileTreeGitState,
  IndexedTreeSnapshot,
  LazyInvalidationEvent,
  Subscribable,
  TreeEditResult,
} from '../../core/index'
import { WorkbenchPortalProvider } from '../../ui/index'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindFileSystemAdapter, FileTreeModel, prepareFileTreeInput } from '../index'
import { FileTreeView, type FileTreeViewHandle } from '../react'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { createTestFileSystemAdapter } from './fixtures'

let heightSpy: ReturnType<typeof vi.spyOn> | null = null
let widthSpy: ReturnType<typeof vi.spyOn> | null = null

async function mouseDrop(source: HTMLElement, target: HTMLElement): Promise<void> {
  const dataTransfer = new DataTransfer()
  const event = (type: string) =>
    Object.assign(new Event(type, { bubbles: true }), { dataTransfer })
  await act(async () => {
    source.dispatchEvent(event('dragstart'))
    target.dispatchEvent(event('drop'))
  })
  expect(dataTransfer.getData('application/x-wb-tree-paths')).toBe('["alpha.txt"]')
}

async function touchDrop(source: HTMLElement, target: HTMLElement): Promise<void> {
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target)
  const pointer = { pointerType: 'touch', pointerId: 1, bubbles: true }
  vi.useFakeTimers()
  try {
    act(() => {
      source.dispatchEvent(new PointerEvent('pointerdown', pointer))
      vi.advanceTimersByTime(450)
    })
    await act(async () => {
      source.dispatchEvent(new PointerEvent('pointerup', pointer))
    })
  } finally {
    vi.useRealTimers()
    hit.mockRestore()
  }
}

class LazyDirectorySlot {
  state: DirectoryLoadState = { status: 'idle' }
  readonly listeners = new Set<() => void>()

  set(next: DirectoryLoadState): void {
    this.state = next
    this.notify()
  }

  notify(): void {
    for (const listener of this.listeners) listener()
  }
}

/** Per-directory lazy load states (each starts idle) that a test adapter serves through `lazy.getDirectoryState`. */
function createLazyDirectorySlots() {
  const slots = new Map<string, LazyDirectorySlot>()
  const slot = (dir: string): LazyDirectorySlot => {
    const existing = slots.get(dir)
    if (existing) return existing
    const created = new LazyDirectorySlot()
    slots.set(dir, created)
    return created
  }
  return {
    slot,
    set: (dir: string, next: DirectoryLoadState): void => slot(dir).set(next),
    getDirectoryState(dir: string): Subscribable<DirectoryLoadState> {
      const entry = slot(dir)
      return {
        getSnapshot: () => entry.state,
        subscribe(listener) {
          entry.listeners.add(listener)
          return () => entry.listeners.delete(listener)
        },
      }
    },
  }
}

/**
 * An indexed adapter over two root files whose checked delete calls `interrupt` after each removal and reports
 * "stopped" once the view aborts the batch.
 */
function createInterruptedBatchDeleteAdapter(
  workspaceId: string,
  paths: readonly [string, string],
  writable: Subscribable<boolean>,
  interrupt: () => void,
) {
  const removed: string[] = []
  const adapter = createTestFileSystemAdapter({
    workspaceId,
    writable,
    indexed: {
      snapshot: createSubscribable({
        revision: 1,
        entries: paths.map((path) => ({ path, kind: 'file' as const })),
        loadedDirectoryPaths: new Set(['']),
      }),
      subscribePatches: () => () => {},
      requestResync: async () => {},
    },
    checkedDelete: {
      async getIdentities(targets) {
        return new Map(targets.map((path) => [path, path]))
      },
      async remove(targets, { signal }) {
        for (const { path } of targets) {
          if (signal?.aborted) return { status: 'stopped', count: removed.length }
          removed.push(path)
          interrupt()
          await Promise.resolve()
        }
        return { status: 'completed' }
      },
    },
  })
  return { adapter, removed }
}

/** Selects `first` through `last` with the keyboard, presses Delete and accepts the confirmation dialog. */
async function deleteSelectedRange(
  host: HTMLElement,
  model: FileTreeModel,
  [first, last]: readonly [string, string],
): Promise<void> {
  const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')
  act(() => {
    model.select(first, 'replace', 'keyboard')
    model.select(last, 'range', 'keyboard')
  })
  await act(async () => {
    scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
  })
  const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="wb-confirm-accept"]')
  expect(confirmBtn).not.toBeNull()
  await act(async () => {
    confirmBtn?.click()
    await Promise.resolve()
  })
}

function createDeferredClosedDirAdapter() {
  const dirs = createLazyDirectorySlots()
  const closedDeferred = Promise.withResolvers<void>()
  let closedLoads = 0

  async function loadDirectory(dirPath: string): Promise<void> {
    if (dirPath === '') {
      dirs.set('', { status: 'loaded', entries: [{ name: 'closed', kind: 'directory' }] })
      return
    }
    if (dirPath !== 'closed') return
    closedLoads += 1
    dirs.set('closed', { status: 'loading' })
    await closedDeferred.promise
    dirs.set('closed', { status: 'loaded', entries: [{ name: 'needle.txt', kind: 'file' }] })
  }

  const adapter = createTestFileSystemAdapter({
    workspaceId: 'ws-inline-onerror',
    listFiles: async () => ['closed/needle.txt'],
    lazy: {
      getDirectoryState: dirs.getDirectoryState,
      loadDirectory,
      subscribeInvalidation: () => () => {},
    },
  })

  return {
    adapter,
    getClosedLoads: () => closedLoads,
    resolveClosed: () => closedDeferred.resolve(),
  }
}

function createInvalidatingFilterAdapter() {
  const rootListeners = new Set<() => void>()
  const closedListeners = new Set<() => void>()
  const invalidationListeners = new Set<(event: LazyInvalidationEvent) => void>()
  let listCalls = 0
  let pendingList: ReturnType<typeof Promise.withResolvers<readonly string[]>> | null = null
  let pendingRootLoad: ReturnType<typeof Promise.withResolvers<void>> | null = null
  let rootState: DirectoryLoadState = {
    status: 'loaded',
    entries: [
      { name: 'closed', kind: 'directory' },
      { name: 'needle-empty', kind: 'directory' },
    ],
  }
  const closedState: DirectoryLoadState = { status: 'idle' }

  function notifyRoot(): void {
    for (const listener of rootListeners) listener()
  }

  function getDirectoryState(dirPath: string): Subscribable<DirectoryLoadState> {
    const isRoot = dirPath === ''
    const listeners = isRoot ? rootListeners : closedListeners
    return {
      getSnapshot: () => (isRoot ? rootState : closedState),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  }

  async function loadDirectory(dirPath: string): Promise<void> {
    if (dirPath !== '') return
    rootState = { status: 'loading' }
    notifyRoot()
    pendingRootLoad = Promise.withResolvers<void>()
    await pendingRootLoad.promise
    rootState = {
      status: 'loaded',
      entries: [
        { name: 'closed', kind: 'directory' },
        { name: 'needle-empty', kind: 'directory' },
      ],
    }
    notifyRoot()
  }

  async function listFiles(): Promise<readonly string[]> {
    listCalls += 1
    if (listCalls === 1) return ['closed/needle.txt']
    pendingList = Promise.withResolvers<readonly string[]>()
    return pendingList.promise
  }

  const adapter = createTestFileSystemAdapter({
    workspaceId: 'ws-filter-focus',
    listFiles,
    lazy: {
      getDirectoryState,
      loadDirectory,
      subscribeInvalidation(listener) {
        invalidationListeners.add(listener)
        return () => invalidationListeners.delete(listener)
      },
    },
  })

  return {
    adapter,
    emitInvalidation(event: LazyInvalidationEvent) {
      for (const listener of invalidationListeners) listener(event)
    },
    resolveNextListFiles(paths: readonly string[]) {
      if (!pendingList) throw new Error('Expected a pending listFiles refresh')
      pendingList.resolve(paths)
      pendingList = null
    },
    resolveRootReload() {
      if (!pendingRootLoad) throw new Error('Expected a pending root loadDirectory')
      pendingRootLoad.resolve()
      pendingRootLoad = null
    },
  }
}

function editTreeName(host: HTMLElement, path: string, name: string): HTMLInputElement {
  const row = host.querySelector<HTMLElement>(`[data-path="${path}"]`)!
  act(() => row.focus())
  act(() => {
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
  })
  return fillTreeName(host, name)
}

function fillTreeName(host: HTMLElement, name: string): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')!
  act(() => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setValue?.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return input
}

beforeEach(() => {
  heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
  widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280)
})

afterEach(() => {
  cleanupMounted()
  heightSpy?.mockRestore()
  widthSpy?.mockRestore()
})

describe('@shaulavo/workbench-tree React view', () => {
  it('observes and retries an externally bound source without taking ownership', async () => {
    const model = new FileTreeModel()
    const loaded = {
      revision: 1,
      entries: [{ path: 'external.ts', kind: 'file' as const }],
      loadedDirectoryPaths: new Set(['']),
    }
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>(loaded)
    const requestResync = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async () => snapshot.set({ ...loaded, revision: 2 }))
    const adapter = {
      listFiles: async () => [],
      indexed: { snapshot, subscribePatches: () => () => {}, requestResync },
    }
    const binding = bindFileSystemAdapter(model, adapter)
    try {
      const host = mount(<FileTreeView model={model} />)
      expect(host.querySelector('[data-testid="wb-tree-row-external.ts"]')).not.toBeNull()
      await act(async () => binding.requestResync())
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="wb-tree-retry-root"]')?.click(),
      )
      expect(requestResync).toHaveBeenCalledTimes(2)
      expect(model.getSnapshot().rows.some((row) => row.type === 'error')).toBe(false)
      act(() => rerender(<div />))
      snapshot.set({ ...loaded, revision: 3 })
      expect(model.index.revision).toBe(3)
    } finally {
      binding.dispose()
    }
  })

  it('clears a reused model when a different workspace is waiting for its indexed snapshot', () => {
    const model = new FileTreeModel()
    function workspace(workspaceId: string, initial?: IndexedTreeSnapshot) {
      const snapshot = createSubscribable(initial)
      const adapter: FileSystemAdapter = {
        ...createDeferredClosedDirAdapter().adapter,
        workspaceId,
        lazy: undefined,
        indexed: { snapshot, subscribePatches: () => () => {}, requestResync: async () => {} },
      }
      return { adapter, snapshot }
    }
    const first = workspace('first', {
      revision: 7,
      entries: [{ path: 'old.ts', kind: 'file' }],
      loadedDirectoryPaths: new Set(['']),
    })
    const second = workspace('second')
    const host = mount(<FileTreeView model={model} adapter={first.adapter} />)
    const oldRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-old.ts"]')
    expect(oldRow).not.toBeNull()
    act(() => model.setSelectedPaths(['old.ts'], { focusedPath: 'old.ts' }))

    act(() => rerender(<FileTreeView model={model} adapter={second.adapter} />))
    expect(host.querySelector('[data-testid="wb-tree-row-old.ts"]')).toBeNull()
    expect(model.getSelectedPaths()).toEqual([])
    act(() =>
      second.snapshot.set({
        revision: 1,
        entries: [{ path: 'new.ts', kind: 'file' }],
        loadedDirectoryPaths: new Set(['']),
      }),
    )
    expect(host.querySelector('[data-testid="wb-tree-row-new.ts"]')).not.toBeNull()
  })

  it.each([
    ['move', false],
    ['move', true],
    ['replacement', false],
    ['replacement', true],
    ['snapshot', false],
    ['snapshot', true],
  ] as const)(
    'restores focus after rename by %s (acknowledged first: %s)',
    async (method, early) => {
      const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
      const reply = Promise.withResolvers<void>()
      const host = mount(<FileTreeView model={model} onRename={() => reply.promise} />)
      const input = editTreeName(host, 'a.txt', 'b.txt')
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      if (early) await act(async () => reply.resolve())
      act(() => {
        const paths = ['b.txt', 'c.txt']
        if (method === 'replacement') return model.replacePreparedInput(prepareFileTreeInput(paths))
        if (method === 'snapshot') {
          model.replaceSnapshot({
            revision: 1,
            entries: paths.map((path) => ({ path, kind: 'file' as const })),
            loadedDirectoryPaths: new Set(['']),
          })
          return
        }
        model.applyPatch({
          kind: 'move',
          baseRevision: 0,
          nextRevision: 1,
          moves: [{ from: 'a.txt', to: 'b.txt', entryKind: 'file' }],
        })
      })
      if (!early) await act(async () => reply.resolve())
      expect(document.activeElement?.getAttribute('data-path')).toBe('b.txt')
      expect(model.getSnapshot().focusedPath).toBe('b.txt')
    },
  )

  it.each([
    ['a', 'a/b', 'n/b', 'move'],
    ['a', 'a/b', 'n', 'replacement'],
    ['a/b', 'a/b', 'a/n', 'segment'],
    ['a', 'a/b/f.txt', 'n/b', 'child'],
    ['a', 'a/b/f.txt', 'a/b/f.txt', 'refused'],
  ] as const)(
    'keeps focus with a rename of %s after returning to %s (target %s, %s)',
    async (from, focused, targetRow, action) => {
      const model = new FileTreeModel({ paths: ['a/b/f.txt'], initialExpanded: ['a', 'a/b'] })
      const ref = createRef<FileTreeViewHandle>()
      const reply = Promise.withResolvers<void>()
      const host = mount(<FileTreeView model={model} ref={ref} onRename={() => reply.promise} />)
      act(() => ref.current!.startRename(from))
      const input = fillTreeName(host, 'n')
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const attr = action === 'segment' ? 'data-wb-drop-segment' : 'data-path'
      const current = host.querySelector<HTMLElement>(`[${attr}="${focused}"]`)!
      act(() => current.focus())
      if (action === 'refused') {
        await act(async () => reply.reject(new Error('refused')))
        expect(document.activeElement).toBe(current)
        return
      }
      await act(async () => reply.resolve())
      expect(document.activeElement).toBe(current)
      act(() => {
        if (action === 'replacement')
          return model.replacePreparedInput(prepareFileTreeInput(['n/b/f.txt']))
        model.applyPatch({
          kind: 'move',
          baseRevision: 0,
          nextRevision: 1,
          moves: [{ from, to: from === 'a' ? 'n' : 'a/n', entryKind: 'directory' }],
        })
      })
      expect(document.activeElement?.getAttribute('data-path')).toBe(targetRow)
    },
  )

  it.each([false, true])(
    'restores focus when the renamed folder contains the focused path (acknowledged first: %s)',
    async (early) => {
      const model = new FileTreeModel({ paths: ['dir/f.txt'], initialExpanded: ['dir'] })
      const ref = createRef<FileTreeViewHandle>()
      const reply = Promise.withResolvers<void>()
      const host = mount(<FileTreeView model={model} ref={ref} onRename={() => reply.promise} />)
      act(() => {
        ref.current!.focusPath('dir/f.txt')
      })
      act(() => ref.current!.startRename('dir'))
      const input = fillTreeName(host, 'new')
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      expect(model.getSnapshot().focusedPath).toBe('dir/f.txt')
      if (early) await act(async () => reply.resolve())
      act(() => {
        model.applyPatch({
          kind: 'move',
          baseRevision: 0,
          nextRevision: 1,
          moves: [{ from: 'dir', to: 'new', entryKind: 'directory' }],
        })
      })
      if (!early) await act(async () => reply.resolve())
      expect(document.activeElement?.getAttribute('data-path')).toBe('new')
      expect(model.getSnapshot().focusedPath).toBe('new')
    },
  )

  it('follows a refocused source row when a host acknowledges before replacing the list', async () => {
    const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
    const reply = Promise.withResolvers<void>()
    const host = mount(<FileTreeView model={model} onRename={() => reply.promise} />)
    const input = editTreeName(host, 'a.txt', 'b.txt')
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    const source = host.querySelector<HTMLElement>('[data-path="a.txt"]')!
    act(() => source.focus())
    await act(async () => reply.resolve())
    expect(document.activeElement).toBe(source)
    act(() => model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'c.txt'])))
    expect(document.activeElement?.getAttribute('data-path')).toBe('b.txt')
  })

  it.each(['published', 'refused', 'acknowledged before publication'])(
    'keeps a newer draft after a delegated rename is %s',
    async (outcome) => {
      const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
      const first = Promise.withResolvers<void>()
      const onRename = vi.fn().mockReturnValueOnce(first.promise)
      const onError = vi.fn()
      const host = mount(<FileTreeView model={model} onRename={onRename} onError={onError} />)
      const input = editTreeName(host, 'a.txt', 'b.txt')
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      expect(onRename).toHaveBeenCalledWith('a.txt', 'b.txt')
      const acknowledged = outcome === 'acknowledged before publication'
      if (acknowledged) await act(async () => first.resolve())
      const next = editTreeName(host, 'c.txt', 'partial')
      expect(document.activeElement).toBe(next)

      const refused = outcome === 'refused'
      await act(async () => {
        if (refused) return
        model.applyPatch({
          kind: 'move',
          baseRevision: 0,
          nextRevision: 1,
          moves: [{ from: 'a.txt', to: 'b.txt', entryKind: 'file' }],
        })
      })
      if (refused) await act(async () => first.reject(new Error('refused')))
      if (outcome === 'published') await act(async () => first.resolve())

      expect(onRename).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledTimes(refused ? 1 : 0)
      expect(document.activeElement).toBe(next)
      expect(next.value).toBe('partial')
      expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'c.txt' })
    },
  )

  it.each(['original', 'filter', 'another row'] as const)(
    'keeps %s focus after a delegated rename is refused',
    async (focus) => {
      const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
      const first = Promise.withResolvers<void>()
      const host = mount(<FileTreeView model={model} onRename={() => first.promise} />)
      const input = editTreeName(host, 'a.txt', 'b.txt')
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const expected = {
        original: '[data-path="a.txt"]',
        filter: '[aria-label="Filter files"]',
        'another row': '[data-path="c.txt"]',
      }[focus]
      const target = host.querySelector<HTMLElement>(expected)!
      if (focus !== 'original') act(() => target.focus())
      await act(async () => first.reject(new Error('refused')))
      expect(document.activeElement === target).toBe(true)
    },
  )

  it("settles only its own mutation when a shared model's view remounts", async () => {
    const first = Promise.withResolvers<TreeEditResult>()
    const second = Promise.withResolvers<TreeEditResult>()
    const move = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const adapter: FileSystemAdapter = {
      ...createDeferredClosedDirAdapter().adapter,
      lazy: undefined,
      move,
    }
    const model = new FileTreeModel({ paths: ['first.ts', 'second.ts'] })
    const view = (key: string) => <FileTreeView key={key} model={model} adapter={adapter} />
    const host = mount(view('first'))
    function rename(path: string, to: string): void {
      act(() => model.setDraft({ mode: 'rename', path }))
      const field = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
      expect(field).not.toBeNull()
      act(() => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setValue?.call(field, to)
        field?.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => {
        field?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
    }

    rename('first.ts', 'new-first.ts')
    act(() => rerender(view('second')))
    rename('second.ts', 'new-second.ts')
    expect(model.index.getPendingOptimistic()).toHaveLength(2)
    await act(async () => first.reject(new Error('first failed')))
    expect(model.index.hasPath('first.ts')).toBe(true)
    expect(model.index.hasPath('new-second.ts')).toBe(true)
    expect(model.index.getPendingOptimistic()).toHaveLength(1)
    await act(async () => second.resolve({ status: 'completed' }))
    expect(model.index.getConfirmedKind('new-second.ts')).toBe('file')
    expect(model.index.getPendingOptimistic()).toHaveLength(0)
  })

  it('renders virtualized rows, navigates with keyboard moving real DOM focus, and opens files', () => {
    const git: FileTreeGitState = {
      statusByPath: new Map([['src/App.tsx', 'modified']]),
      directoriesWithChanges: new Set(['src']),
      ignoredDirectories: new Set(['node_modules']),
    }
    const model = new FileTreeModel({
      paths: ['src/App.tsx', 'CLAUDE.md', 'node_modules/dep/index.js'],
      initialExpanded: ['src'],
      git,
    })
    const onOpenFile = vi.fn()
    const host = mount(<FileTreeView model={model} onOpenFile={onOpenFile} />)

    const claudeRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-CLAUDE.md"]')
    const srcRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-src"]')
    const appRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-src/App.tsx"]')
    expect(claudeRow).not.toBeNull()
    expect(srcRow?.querySelector('[data-wb-git-dot="true"]')).not.toBeNull()
    expect(appRow?.querySelector('.wb-tree-git-badge')?.textContent).toBe('M')

    act(() => {
      srcRow?.click()
    })
    // Clicking expanded src collapses it; click again to re-expand.
    expect(model.getSnapshot().expanded.has('src')).toBe(false)
    act(() => {
      srcRow?.click()
    })
    expect(model.getSnapshot().expanded.has('src')).toBe(true)

    const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')
    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(model.getSnapshot().focusedPath).toBe('src/App.tsx')
    expect(document.activeElement).toBe(
      host.querySelector('[data-testid="wb-tree-row-src/App.tsx"]'),
    )

    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onOpenFile).toHaveBeenCalledWith('src/App.tsx', {
      shouldFocusEditor: true,
      origin: 'keyboard',
    })
  })

  it('seeds inline filter on typing and respects reactive adapter.writable for F2 rename', () => {
    const writableSub = createSubscribable(false)
    const move = vi.fn(async (): Promise<TreeEditResult> => ({ status: 'completed' }))
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'test-view-indexed',
      writable: writableSub,
      indexed: {
        snapshot: createSubscribable({
          revision: 1,
          entries: [
            { path: 'README.md', kind: 'file' as const },
            { path: 'CLAUDE.md', kind: 'file' as const },
          ],
          loadedDirectoryPaths: new Set(['']),
        }),
        subscribePatches: () => () => {},
        requestResync: async () => {},
      },
      listFiles: async () => ['README.md', 'CLAUDE.md'],
      move,
    })

    const model = new FileTreeModel()
    const host = mount(<FileTreeView model={model} adapter={adapter} />)
    const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')

    act(() => {
      host.querySelector<HTMLElement>('[data-testid="wb-tree-row-README.md"]')?.click()
    })
    // Read-only initially: F2 must NOT open rename input.
    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
    })
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).toBeNull()

    // Flip adapter.writable reactively to true: F2 now opens inline rename!
    act(() => {
      writableSub.set(true)
    })
    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
    })
    const input = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
    expect(input).not.toBeNull()

    act(() => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).toBeNull()

    // Typing a printable key seeds FilterField directly.
    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }))
    })
    expect(model.getSnapshot().filter).toBe('c')
  })

  it('renders lazy error row and retries directory load when Retry button is clicked', async () => {
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'remote', kind: 'directory' }],
    })
    const remoteState = createSubscribable<DirectoryLoadState>({
      status: 'error',
      message: 'Network timeout',
      retryable: true,
    })
    const loadDirectory = vi.fn(async (dir: string) => {
      if (dir === 'remote') {
        remoteState.set({ status: 'loaded', entries: [{ name: 'recovered.ts', kind: 'file' }] })
      }
    })

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'test-view-lazy',
      lazy: {
        getDirectoryState: (dir) => (dir === '' ? rootState : remoteState),
        loadDirectory,
        subscribeInvalidation: () => () => {},
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['remote'] })
    const host = mount(<FileTreeView model={model} adapter={adapter} />)

    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="wb-tree-retry-remote"]')
    expect(retryBtn).not.toBeNull()

    await act(async () => {
      retryBtn?.click()
      await Promise.resolve()
    })
    expect(loadDirectory).toHaveBeenCalledWith('remote', { force: true })
    expect(host.querySelector('[data-testid="wb-tree-row-remote/recovered.ts"]')).not.toBeNull()
  })

  it('exposes an initial Tab stop, transfers focus on compact collapse, rechecks writability at commit, and executes touch long-press drop', async () => {
    vi.useFakeTimers()
    try {
      const writableSub = createSubscribable(true)
      const move = vi.fn(async (): Promise<TreeEditResult> => ({ status: 'completed' }))
      const adapter = createTestFileSystemAdapter({
        workspaceId: 'test-view-guards',
        writable: writableSub,
        indexed: {
          snapshot: createSubscribable({
            revision: 1,
            entries: [
              { path: 'a/b/item.ts', kind: 'file' as const },
              { path: 'dest', kind: 'directory' as const },
              { path: 'note.md', kind: 'file' as const },
            ],
            loadedDirectoryPaths: new Set(['', 'a', 'a/b', 'dest']),
          }),
          subscribePatches: () => () => {},
          requestResync: async () => {},
        },
        move,
      })

      const model = new FileTreeModel({ initialExpanded: ['a', 'a/b'] })
      const host = mount(<FileTreeView model={model} adapter={adapter} />)

      // Initial populated tree exposes exactly one Tab stop on the first entry row.
      const tabStops = host.querySelectorAll('[tabindex="0"]')
      expect(tabStops).toHaveLength(1)
      expect(tabStops[0]?.getAttribute('data-path')).toBe('a/b')

      // ArrowLeft on expanded compact chain `a/b` collapses `a` and moves focus to `a`.
      const compactRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-a/b"]')
      const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')
      act(() => {
        compactRow?.focus()
      })
      act(() => {
        scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      })
      expect(model.getSnapshot().focusedPath).toBe('a')
      expect(document.activeElement).toBe(host.querySelector('[data-testid="wb-tree-row-a"]'))

      // Opening rename while writable, flipping read-only before Enter, must block adapter.move.
      act(() => {
        host.querySelector<HTMLElement>('[data-testid="wb-tree-row-note.md"]')?.click()
      })
      act(() => {
        scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
      })
      const input = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
      expect(input).not.toBeNull()
      act(() => {
        writableSub.set(false)
      })
      act(() => {
        if (input) {
          input.value = 'blocked.md'
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
      })
      expect(move).not.toHaveBeenCalled()

      // Re-enable writable and execute pointer-driven touch long-press drag of note.md onto dest.
      act(() => {
        writableSub.set(true)
      })
      const noteRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-note.md"]')
      const destRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-dest"]')
      expect(noteRow).not.toBeNull()
      expect(destRow).not.toBeNull()

      const elementFromPointSpy = vi
        .spyOn(document, 'elementFromPoint')
        .mockReturnValue(destRow as Element)

      act(() => {
        noteRow?.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerId: 7,
            pointerType: 'touch',
            clientX: 20,
            clientY: 80,
            bubbles: true,
          }),
        )
      })
      act(() => {
        vi.advanceTimersByTime(450)
      })
      act(() => {
        noteRow?.dispatchEvent(
          new PointerEvent('pointermove', {
            pointerId: 7,
            pointerType: 'touch',
            clientX: 20,
            clientY: 40,
            bubbles: true,
          }),
        )
      })
      await act(async () => {
        noteRow?.dispatchEvent(
          new PointerEvent('pointerup', {
            pointerId: 7,
            pointerType: 'touch',
            clientX: 20,
            clientY: 40,
            bubbles: true,
          }),
        )
        await Promise.resolve()
      })
      expect(move).toHaveBeenCalledTimes(1)
      expect(move).toHaveBeenCalledWith(
        [{ from: 'note.md', to: 'dest/note.md', entryKind: 'file' }],
        {
          operationId: expect.any(String),
          signal: expect.any(AbortSignal),
        },
      )
      elementFromPointSpy.mockRestore()

      // Touch drag hovered over dest but released outside tree MUST NOT commit a move.
      move.mockClear()
      const movedNoteRow = host.querySelector<HTMLElement>(
        '[data-testid="wb-tree-row-dest/note.md"]',
      )
      const outsideSpy = vi
        .spyOn(document, 'elementFromPoint')
        .mockReturnValueOnce(host.querySelector('[data-testid="wb-tree-row-a"]') as Element)
        .mockReturnValueOnce(document.body)
      act(() => {
        movedNoteRow?.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerId: 8,
            pointerType: 'touch',
            clientX: 20,
            clientY: 80,
            bubbles: true,
          }),
        )
      })
      act(() => {
        vi.advanceTimersByTime(450)
      })
      act(() => {
        movedNoteRow?.dispatchEvent(
          new PointerEvent('pointermove', {
            pointerId: 8,
            pointerType: 'touch',
            clientX: 20,
            clientY: 20,
            bubbles: true,
          }),
        )
      })
      await act(async () => {
        movedNoteRow?.dispatchEvent(
          new PointerEvent('pointerup', {
            pointerId: 8,
            pointerType: 'touch',
            clientX: 500,
            clientY: 500,
            bubbles: true,
          }),
        )
        await Promise.resolve()
      })
      expect(move).not.toHaveBeenCalled()
      outsideSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops a batch delete mid-loop when adapter.writable turns false', async () => {
    const writableSub = createSubscribable(true)
    const { adapter, removed } = createInterruptedBatchDeleteAdapter(
      'test-batch-writable',
      ['one.ts', 'two.ts'],
      writableSub,
      () => writableSub.set(false),
    )

    const model = new FileTreeModel()
    const host = mount(<FileTreeView model={model} adapter={adapter} />)
    await deleteSelectedRange(host, model, ['one.ts', 'two.ts'])
    expect(removed).toEqual(['one.ts'])
    expect(model.index.hasPath('two.ts')).toBe(true)
  })

  it('stops a batch delete mid-loop when the readOnly prop flips to true', async () => {
    const flipRef: { current?: () => void } = {}
    const { adapter, removed } = createInterruptedBatchDeleteAdapter(
      'test-batch-readonly-prop',
      ['alpha.ts', 'beta.ts'],
      createSubscribable(true),
      () => flipRef.current?.(),
    )

    const model = new FileTreeModel()
    const host = mount(<FileTreeView model={model} adapter={adapter} readOnly={false} />)
    flipRef.current = () => {
      act(() => {
        rerender(<FileTreeView model={model} adapter={adapter} readOnly />)
      })
    }

    await deleteSelectedRange(host, model, ['alpha.ts', 'beta.ts'])
    expect(removed).toEqual(['alpha.ts'])
    expect(model.index.hasPath('beta.ts')).toBe(true)
  })

  it('resets canvas and row transforms cleanly when toggling directDomUpdates at runtime', () => {
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-wb-tree-scroller') ? 260 : 26
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return 260
      },
    })

    try {
      const model = new FileTreeModel({ paths: ['a.ts', 'b.ts', 'c.ts'] })
      const host = mount(<FileTreeView model={model} directDomUpdates={true} showFilter={false} />)
      const directSlots = host.querySelectorAll<HTMLDivElement>('.wb-tree-slot')
      expect(directSlots.length).toBe(3)
      expect(directSlots[1]?.style.transform).toContain('translate3d(0, 26px, 0)')

      act(() => {
        rerender(<FileTreeView model={model} directDomUpdates={false} showFilter={false} />)
      })
      const reactSlots = host.querySelectorAll<HTMLDivElement>('.wb-tree-slot')
      expect(reactSlots[1]?.style.transform).toBe('translateY(26px)')

      act(() => {
        rerender(<FileTreeView model={model} directDomUpdates={true} showFilter={false} />)
      })
      const backOnSlots = host.querySelectorAll<HTMLDivElement>('.wb-tree-slot')
      expect(backOnSlots[1]?.style.transform).toContain('translate3d(0, 26px, 0)')
    } finally {
      if (origClientHeight)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      if (origClientWidth)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
    }
  })

  it('supports imperative handleRef, rowHeight, decorations, row element tracking, and delegated menu/delete/mutations', async () => {
    const model = new FileTreeModel({
      paths: ['src/a.ts', 'src/b.ts', 'README.md'],
      initialExpanded: ['src'],
    })
    const handleRef = createRef<FileTreeViewHandle>()
    const onRequestContextMenu = vi.fn()
    const onRequestDelete = vi.fn()
    const onCreate = vi.fn()
    const onRename = vi.fn()
    const onExpandChange = vi.fn()
    const onSelectionChange = vi.fn()
    const onScrollTopChange = vi.fn()
    const mountedElements = new Map<string, HTMLElement>()

    const host = mount(
      <FileTreeView
        model={model}
        ref={handleRef}
        rowHeight={20}
        initialScrollTop={12}
        onScrollTopChange={onScrollTopChange}
        activePath='src/a.ts'
        loadingPaths={new Set(['src/b.ts'])}
        renderRowDecoration={(row) =>
          row.path === 'src' ? <span data-testid='custom-dec'>loading</span> : null
        }
        onRowElementChange={(path, element) => {
          if (element) mountedElements.set(path, element)
          else mountedElements.delete(path)
        }}
        onRequestContextMenu={onRequestContextMenu}
        onRequestDelete={onRequestDelete}
        onCreate={onCreate}
        onRename={onRename}
        onExpandChange={onExpandChange}
        onSelectionChange={onSelectionChange}
      />,
    )

    // Row height override & initialScrollTop
    const firstSlot = host.querySelector<HTMLDivElement>('.wb-tree-slot')
    const viewportWrap = host.querySelector<HTMLDivElement>('.wb-tree-viewport-wrap')
    expect(firstSlot?.style.height).toBe('20px')
    expect(viewportWrap?.style.getPropertyValue('--wb-tree-row-height')).toBe('20px')
    expect(handleRef.current?.getScrollElement()?.scrollTop).toBe(12)

    // Active, loading, custom decoration, and row element registration
    const aRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-src/a.ts"]')
    const bRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-src/b.ts"]')
    expect(aRow?.getAttribute('aria-current')).toBe('true')
    expect(aRow?.getAttribute('data-active')).toBe('true')
    expect(bRow?.getAttribute('data-loading')).toBe('true')
    expect(host.querySelector('[data-testid="custom-dec"]')?.textContent).toBe('loading')
    expect(mountedElements.get('src/a.ts')).toBe(aRow)

    // Context menu delegation for row and root background
    act(() => {
      aRow?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 60 }),
      )
    })
    expect(onRequestContextMenu).toHaveBeenCalledTimes(1)
    expect(onRequestContextMenu.mock.calls[0]?.[0]?.path).toBe('src/a.ts')
    expect(onRequestContextMenu.mock.calls[0]?.[1]).toEqual({ x: 40, y: 60 })

    const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')
    act(() => {
      scroller?.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 180 }),
      )
    })
    expect(onRequestContextMenu).toHaveBeenCalledTimes(2)
    expect(onRequestContextMenu.mock.calls[1]?.[0]).toBeNull()

    // Delegated delete via keyboard
    act(() => {
      scroller?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onRequestDelete).toHaveBeenCalledWith(['src/a.ts'])

    // Imperative startCreate -> delegates to onCreate
    act(() => {
      handleRef.current?.startCreate('src', 'file')
    })
    const draftInput = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
    expect(draftInput).not.toBeNull()
    await act(async () => {
      if (draftInput) {
        draftInput.value = 'c\\d.ts'
        draftInput.dispatchEvent(new Event('input', { bubbles: true }))
        draftInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      }
      await Promise.resolve()
    })
    // A backslash is an ordinary name character, as in listings.
    expect(onCreate).toHaveBeenCalledWith('src', 'file', 'c\\d.ts')

    // Imperative startRename -> delegates to onRename
    act(() => {
      handleRef.current?.startRename('README.md')
    })
    const renameInput = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
    await act(async () => {
      if (renameInput) {
        renameInput.value = 'NOTES\\v2.md'
        renameInput.dispatchEvent(new Event('input', { bubbles: true }))
        renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      }
      await Promise.resolve()
    })
    expect(onRename).toHaveBeenCalledWith('README.md', 'NOTES\\v2.md')

    // Cmd+A selects all, collapseAll collapses expanded folders, replacePreparedInput swaps O(1)
    act(() => {
      scroller?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }),
      )
    })
    expect(model.getSelectedPaths().length).toBe(4)
    expect(onSelectionChange).toHaveBeenCalled()

    act(() => {
      handleRef.current?.collapseAll()
    })
    expect(model.getExpandedPaths()).toEqual([])

    act(() => {
      model.replacePreparedInput(prepareFileTreeInput(['fresh/index.ts']))
    })
    expect(model.index.hasPath('fresh/index.ts')).toBe(true)
    expect(model.index.hasPath('README.md')).toBe(false)

    // Imperative focusPath expands ancestors and focuses row
    act(() => {
      expect(handleRef.current?.focusPath('fresh/index.ts')).toBe(true)
    })
    expect(model.getSnapshot().expanded.has('fresh')).toBe(true)
    expect(model.getSnapshot().focusedPath).toBe('fresh/index.ts')
  })

  it('keeps drafts visible, routes delegated errors to onError, rejects filtered focusPath, enforces touch canDrag, cleans external dragleave, and renames clicked compact segment', async () => {
    vi.useFakeTimers()
    try {
      const model = new FileTreeModel({
        paths: ['a/b/leaf.ts', 'dir/child.ts', 'README.md'],
        initialExpanded: ['a', 'a/b'],
      })
      const handleRef = createRef<FileTreeViewHandle>()
      const onError = vi.fn()
      const onCreate = vi.fn(async () => {
        throw new Error('create boom')
      })
      const onRename = vi.fn(async () => {
        throw new Error('rename boom')
      })
      const onMove = vi.fn(async () => {
        throw new Error('move boom')
      })
      const canDrag = vi.fn((paths: readonly string[]) => !paths.includes('README.md'))
      const onExternalDrop = vi.fn()

      const host = mount(
        <FileTreeView
          model={model}
          ref={handleRef}
          onCreate={onCreate}
          onRename={onRename}
          onMove={onMove}
          onError={onError}
          canDrag={canDrag}
          onExternalDrop={onExternalDrop}
        />,
      )

      // 1. startRename on a collapsed child expands ancestors so the input is visible.
      act(() => {
        handleRef.current?.startRename('dir/child.ts')
      })
      expect(model.getSnapshot().expanded.has('dir')).toBe(true)
      const renameInput = host.querySelector<HTMLInputElement>(
        '[data-testid="wb-tree-inline-input"]',
      )
      expect(renameInput).not.toBeNull()
      await act(async () => {
        if (renameInput) {
          renameInput.value = 'renamed.ts'
          renameInput.dispatchEvent(new Event('input', { bubbles: true }))
          renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
        await Promise.resolve()
      })
      expect(onRename).toHaveBeenCalledWith('dir/child.ts', 'dir/renamed.ts')
      expect(onError).toHaveBeenCalledWith('Unable to rename child.ts', expect.any(Error))

      // 2. focusPath on a filtered-out path returns false and leaves no stale focus request.
      act(() => {
        model.setFilter('README')
        handleRef.current?.focusPath('README.md')
      })
      const readmeRowEl = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-README.md"]')
      expect(document.activeElement).toBe(readmeRowEl)
      act(() => {
        expect(handleRef.current?.focusPath('dir/child.ts')).toBe(false)
      })
      expect(model.getSnapshot().focusedPath).toBe('README.md')
      act(() => {
        model.setFilter('')
      })
      expect(document.activeElement).toBe(readmeRowEl)

      // 3. startCreate while filtered clears filter so draft input is rendered and delegated error hits onError.
      act(() => {
        model.setFilter('README')
      })
      act(() => {
        handleRef.current?.startCreate('dir', 'file')
      })
      expect(model.getSnapshot().filter).toBe('')
      const createInput = host.querySelector<HTMLInputElement>(
        '[data-testid="wb-tree-inline-input"]',
      )
      expect(createInput).not.toBeNull()
      await act(async () => {
        if (createInput) {
          createInput.value = 'new.ts'
          createInput.dispatchEvent(new Event('input', { bubbles: true }))
          createInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        }
        await Promise.resolve()
      })
      expect(onCreate).toHaveBeenCalledWith('dir', 'file', 'new.ts')
      expect(onError).toHaveBeenCalledWith('Unable to create new.ts', expect.any(Error))

      // 4. Full double-click sequence (click 1, click 2, dblclick) on compact segment `a` inside `a / b` renames `a`, not `a/b`.
      // Clicking the terminal segment `a/b` toggles expansion, while clicking ancestor `a` only selects `a`.
      expect(readmeRowEl?.getAttribute('aria-label')).toBe('README.md')

      const segB = host.querySelector<HTMLButtonElement>('[data-testid="wb-tree-segment-a/b"]')
      expect(segB).not.toBeNull()
      const wasExpanded = model.getSnapshot().expanded.has('a/b')
      act(() => {
        segB?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      })
      expect(model.getSnapshot().expanded.has('a/b')).toBe(!wasExpanded)
      act(() => {
        segB?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      })
      expect(model.getSnapshot().expanded.has('a/b')).toBe(wasExpanded)

      const segA = host.querySelector<HTMLButtonElement>('[data-testid="wb-tree-segment-a"]')
      expect(segA).not.toBeNull()
      act(() => {
        segA?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      })
      act(() => {
        segA?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
      })
      expect(host.querySelector('[data-testid="wb-tree-segment-a"]')).not.toBeNull()
      act(() => {
        segA?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
      })
      expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'a' })
      act(() => {
        model.setDraft(undefined)
      })

      // 5. Touch long-press respects canDrag (README.md is disallowed).
      const readmeRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-README.md"]')
      act(() => {
        readmeRow?.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerId: 9,
            pointerType: 'touch',
            clientX: 10,
            clientY: 10,
            bubbles: true,
          }),
        )
      })
      act(() => {
        vi.advanceTimersByTime(450)
      })
      const scroller = host.querySelector<HTMLElement>('[data-wb-tree-scroller]')
      expect(scroller?.getAttribute('data-touch-dragging')).toBeNull()
      expect(canDrag).toHaveBeenCalledWith(['README.md'])

      // 6. Canceled external drag clears drop highlight on dragleave, while internal drag retains sources across leave/re-enter.
      const dirRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-dir"]')
      const dragOverEvent = new Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(dragOverEvent, 'dataTransfer', {
        value: { types: ['Files'], dropEffect: 'none' },
      })
      act(() => {
        dirRow?.dispatchEvent(dragOverEvent)
      })
      expect(dirRow?.getAttribute('data-drop-target')).toBe('true')
      const dragLeaveEvent = new Event('dragleave', { bubbles: true })
      Object.defineProperty(dragLeaveEvent, 'relatedTarget', { value: document.body })
      act(() => {
        scroller?.dispatchEvent(dragLeaveEvent)
      })
      expect(dirRow?.getAttribute('data-drop-target')).toBeNull()

      // Internal drag of dir/child.ts leaves scroller, re-enters over `a`, and still executes move.
      const childRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-dir/child.ts"]')
      const aRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-a/b"]')
      const dt = { effectAllowed: '', dropEffect: '', types: [] as string[], setData: vi.fn() }
      const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
      Object.defineProperty(dragStart, 'dataTransfer', { value: dt })
      act(() => {
        childRow?.dispatchEvent(dragStart)
      })
      const internalLeave = new Event('dragleave', { bubbles: true })
      Object.defineProperty(internalLeave, 'relatedTarget', { value: document.body })
      act(() => {
        scroller?.dispatchEvent(internalLeave)
      })
      const internalReenter = new Event('dragover', { bubbles: true, cancelable: true })
      Object.defineProperty(internalReenter, 'dataTransfer', { value: dt })
      act(() => {
        aRow?.dispatchEvent(internalReenter)
      })
      expect(aRow?.getAttribute('data-drop-target')).toBe('true')
      const internalDrop = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(internalDrop, 'dataTransfer', { value: dt })
      await act(async () => {
        aRow?.dispatchEvent(internalDrop)
        await Promise.resolve()
      })
      expect(onMove).toHaveBeenCalledWith([{ from: 'dir/child.ts', to: 'a/b/child.ts' }])
      expect(onError).toHaveBeenCalledWith('Unable to move selected items', expect.any(Error))

      // 7. F2 rename while filtered clears the filter and expands collapsed ancestors before opening input.
      act(() => {
        model.setExpanded('dir', false)
        model.setFilter('child')
        model.select('dir/child.ts', 'replace', 'keyboard')
      })
      const filteredChildRow = host.querySelector<HTMLElement>(
        '[data-testid="wb-tree-row-dir/child.ts"]',
      )
      expect(filteredChildRow).not.toBeNull()
      act(() => {
        filteredChildRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
      })
      expect(model.getSnapshot().filter).toBe('')
      expect(model.getSnapshot().expanded.has('dir')).toBe(true)
      expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'dir/child.ts' })
      expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).not.toBeNull()
      act(() => {
        model.setDraft(undefined)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores row focus when built-in context menu closes with Escape while keeping Rename input focused', async () => {
    const model = new FileTreeModel({
      paths: ['CLAUDE.md', 'src/index.ts'],
      initialExpanded: ['src'],
    })
    const host = mount(
      <WorkbenchPortalProvider>
        <FileTreeView model={model} />
      </WorkbenchPortalProvider>,
    )

    const claudeRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-CLAUDE.md"]')
    expect(claudeRow).not.toBeNull()
    act(() => {
      claudeRow?.focus()
    })
    expect(document.activeElement).toBe(claudeRow)

    await act(async () => {
      claudeRow?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }),
      )
      await Promise.resolve()
    })
    const menuPopup = host.querySelector<HTMLElement>('[data-wb-point-context-menu]')
    expect(menuPopup).not.toBeNull()

    // Escape closes the menu and restores focus to the triggering row.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await Promise.resolve()
    })
    expect(host.querySelector('[data-wb-point-context-menu]')).toBeNull()
    expect(document.activeElement).toBe(claudeRow)

    // Reopen and choose Rename: focus must stay on the newly mounted inline rename input.
    await act(async () => {
      claudeRow?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }),
      )
      await Promise.resolve()
    })
    const renameItem = host.querySelector<HTMLElement>('[data-testid="wb-tree-ctx-rename"]')
    expect(renameItem).not.toBeNull()
    act(() => {
      renameItem?.click()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'CLAUDE.md' })
    const inlineInput = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
    expect(inlineInput).not.toBeNull()
    expect(document.activeElement).toBe(inlineInput)
  })

  it('falls back to focused row on keyboard Delete, honors externalCommands, and sets data-guide-level', async () => {
    const onRequestDelete = vi.fn()
    const model = new FileTreeModel({
      paths: ['src/a.ts', 'a/b/c.ts', 'README.md'],
      initialExpanded: ['src', 'a', 'a/b'],
    })
    const host = mount(<FileTreeView model={model} onRequestDelete={onRequestDelete} />)

    // Indent guide carries 0-based depth level for consumer syntax-color styling.
    const guide = host.querySelector<HTMLElement>(
      '[data-testid="wb-tree-row-src/a.ts"] .wb-tree-guide',
    )
    expect(guide?.getAttribute('data-guide-level')).toBe('0')

    // Focused row with empty selection still triggers onRequestDelete on Delete key.
    const readmeRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-README.md"]')
    act(() => {
      readmeRow?.focus()
    })
    expect(model.getSelectedPaths()).toEqual([])
    act(() => {
      readmeRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onRequestDelete).toHaveBeenCalledWith(['README.md'])

    // Focused intermediate compact segment `a` inside `a/b` deletes `a`, not `a/b`.
    onRequestDelete.mockClear()
    const compactRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-a/b"]')
    act(() => {
      model.setFocusedPath('a', 'keyboard')
    })
    act(() => {
      compactRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onRequestDelete).toHaveBeenCalledWith(['a'])

    // externalCommands suppresses built-in F2/Mod+A/Space/Delete shortcuts so consumer keymaps own them.
    onRequestDelete.mockClear()
    const extModel = new FileTreeModel({ paths: ['README.md', 'notes.md'] })
    const extHost = mount(
      <FileTreeView
        model={extModel}
        onRequestDelete={onRequestDelete}
        externalCommands={new Set(['rename', 'selectAll', 'toggleMark', 'delete'])}
      />,
    )
    const extRow = extHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-README.md"]')
    act(() => {
      extRow?.focus()
    })
    act(() => {
      extRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
      extRow?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }),
      )
      extRow?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
      extRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(extModel.getSnapshot().draft).toBeUndefined()
    expect(extModel.getSelectedPaths()).toEqual([])
    expect(onRequestDelete).not.toHaveBeenCalled()

    // Adapterless delete reconciles selection/focus on completion so a subsequent Delete targets the surviving row.
    const delModel = new FileTreeModel({ paths: ['gone.ts', 'keep.ts'] })
    const delHost = mount(<FileTreeView model={delModel} />)
    const goneRow = delHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-gone.ts"]')
    act(() => {
      goneRow?.click()
    })
    expect(delModel.getSelectedPaths()).toEqual(['gone.ts'])
    await act(async () => {
      goneRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    const confirmBtn = delHost.querySelector<HTMLButtonElement>('[data-testid="wb-confirm-accept"]')
    expect(confirmBtn).not.toBeNull()
    await act(async () => {
      confirmBtn?.click()
      await Promise.resolve()
    })
    expect(delModel.index.hasPath('gone.ts')).toBe(false)
    expect(delModel.getSelectedPaths()).toEqual([])
    expect(delModel.getSnapshot().focusedPath).toBeUndefined()

    // Partial batch delete rollback during a lazy reset prunes only the deleted path and keeps the surviving row's focus/selection.
    const rootState = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [
        { name: 'first.ts', kind: 'file' },
        { name: 'second.ts', kind: 'file' },
      ],
    })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    const onPartialError = vi.fn()
    const partialAdapter = createTestFileSystemAdapter({
      workspaceId: 'test-partial-reset',
      lazy: {
        getDirectoryState: () => rootState,
        loadDirectory: async () => {},
        subscribeInvalidation(listener) {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
      checkedDelete: {
        async getIdentities(paths) {
          return new Map(paths.map((path) => [path, path]))
        },
        async remove() {
          rootState.set({ status: 'loaded', entries: [{ name: 'second.ts', kind: 'file' }] })
          for (const listener of invListeners) {
            listener({
              reset: true,
              directories: [],
              operations: [{ kind: 'remove', path: 'first.ts' }],
            })
          }
          return { status: 'failed', count: 1, error: new Error('second delete failed') }
        },
      },
    })
    const partialModel = new FileTreeModel()
    const partialHost = mount(
      <FileTreeView model={partialModel} adapter={partialAdapter} onError={onPartialError} />,
    )
    act(() => {
      partialModel.setSelectedPaths(['first.ts', 'second.ts'], {
        focusedPath: 'second.ts',
        modality: 'keyboard',
      })
    })
    const secondRow = partialHost.querySelector<HTMLElement>(
      '[data-testid="wb-tree-row-second.ts"]',
    )
    await act(async () => {
      secondRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    const partialConfirm = partialHost.querySelector<HTMLButtonElement>(
      '[data-testid="wb-confirm-accept"]',
    )
    await act(async () => {
      partialConfirm?.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onPartialError).toHaveBeenCalledTimes(1)
    expect(partialModel.getSelectedPaths()).toEqual(['second.ts'])
    expect(partialModel.getSnapshot().focusedPath).toBe('second.ts')

    // Drag move rebases selection/focus to destination path, and filtered Delete targets only visible selected rows.
    const moveModel = new FileTreeModel({
      paths: ['renamed/a.txt', 'other/keep.txt', 'alpha.txt', 'beta.txt'],
      initialExpanded: ['renamed', 'other'],
    })
    const onFilteredDelete = vi.fn()
    const moveHost = mount(<FileTreeView model={moveModel} onRequestDelete={onFilteredDelete} />)
    const renamedRow = moveHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-renamed"]')
    const otherRow = moveHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-other"]')
    act(() => {
      renamedRow?.click()
    })
    const dt = { effectAllowed: '', dropEffect: '', types: [] as string[], setData: vi.fn() }
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: dt })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: dt })
    act(() => {
      renamedRow?.dispatchEvent(dragStart)
      otherRow?.dispatchEvent(drop)
    })
    expect(moveModel.getSelectedPaths()).toEqual(['other/renamed'])
    expect(moveModel.getSnapshot().focusedPath).toBe('other/renamed')

    // Filter hides beta.txt while alpha.txt and beta.txt are selected: Delete targets only visible alpha.txt.
    act(() => {
      moveModel.setSelectedPaths(['alpha.txt', 'beta.txt'], {
        focusedPath: 'alpha.txt',
        modality: 'keyboard',
      })
      moveModel.setFilter('alpha')
    })
    const alphaRow = moveHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-alpha.txt"]')
    act(() => {
      alphaRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onFilteredDelete).toHaveBeenCalledWith(['alpha.txt'])

    // When filter hides every selected path, Delete does not fall back to an unrelated focused row.
    onFilteredDelete.mockClear()
    act(() => {
      moveModel.setSelectedPaths(['beta.txt'], { focusedPath: 'alpha.txt', modality: 'keyboard' })
    })
    act(() => {
      alphaRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
    })
    expect(onFilteredDelete).not.toHaveBeenCalled()
  })

  it.each([
    ['mouse', mouseDrop],
    ['touch', touchDrop],
  ] as const)('limits %s drag sources to visible selected paths', async (_, drop) => {
    const model = new FileTreeModel({ paths: ['alpha.txt', 'beta.txt', 'alpha-dest/'] })
    model.setSelectedPaths(['alpha.txt', 'beta.txt'])
    model.setFilter('alpha')
    const onMove = vi.fn()
    const canDrag = vi.fn(() => true)
    const canDrop = vi.fn(() => true)
    const host = mount(
      <FileTreeView model={model} onMove={onMove} canDrag={canDrag} canDrop={canDrop} />,
    )
    const source = host.querySelector<HTMLElement>('[data-path="alpha.txt"]')!
    const target = host.querySelector<HTMLElement>('[data-path="alpha-dest"]')!
    expect(model.getSelectedPaths()).toEqual(['alpha.txt', 'beta.txt'])
    expect(model.getSnapshot().projection.rowIndexByPath.has('beta.txt')).toBe(false)

    await drop(source, target)
    expect(canDrag).toHaveBeenCalledWith(['alpha.txt'])
    expect(canDrop).toHaveBeenCalledWith(['alpha.txt'], 'alpha-dest')
    expect(onMove).toHaveBeenCalledExactlyOnceWith([
      { from: 'alpha.txt', to: 'alpha-dest/alpha.txt' },
    ])
  })

  it('preflights multi-select move collisions before moving any item and restores initialScrollTop after lazy rows load', async () => {
    const moveCalls: { from: string; to: string }[] = []
    const onMoveError = vi.fn()
    const collisionModel = new FileTreeModel({
      paths: ['a.txt', 'b.txt', 'dest/b.txt'],
      initialExpanded: ['dest'],
    })
    const collisionAdapter = createTestFileSystemAdapter({
      workspaceId: 'move-preflight',
      listFiles: async () => ['a.txt', 'b.txt', 'dest/b.txt'],
      readText: async () => undefined,
      size: async () => undefined,
      move: async (moves) => {
        moveCalls.push(...moves)
        return { status: 'completed' }
      },
    })
    const host = mount(
      <FileTreeView model={collisionModel} adapter={collisionAdapter} onError={onMoveError} />,
    )
    act(() => {
      collisionModel.setSelectedPaths(['a.txt', 'b.txt'], {
        focusedPath: 'a.txt',
        modality: 'pointer',
      })
    })
    const aRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-a.txt"]')
    const destRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-dest"]')
    const dt = { effectAllowed: '', dropEffect: '', types: [] as string[], setData: vi.fn() }
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStart, 'dataTransfer', { value: dt })
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: dt })
    await act(async () => {
      aRow?.dispatchEvent(dragStart)
      destRow?.dispatchEvent(drop)
      await Promise.resolve()
    })
    expect(moveCalls).toEqual([])
    expect(onMoveError).toHaveBeenCalledTimes(1)
    expect(collisionModel.index.hasPath('a.txt')).toBe(true)
    expect(collisionModel.index.hasPath('dest/a.txt')).toBe(false)

    // Deferred initialScrollTop restoration waits until lazy rows arrive.
    const lazyScrollModel = new FileTreeModel()
    const onScrollTopChange = vi.fn()
    const scrollHost = mount(
      <FileTreeView
        model={lazyScrollModel}
        rowHeight={26}
        initialScrollTop={800}
        onScrollTopChange={onScrollTopChange}
      />,
    )
    const scroller = scrollHost.querySelector<HTMLDivElement>('[data-wb-tree-scroller]')!
    expect(scroller.scrollTop).toBe(0)

    const manyFiles = Array.from({ length: 100 }, (_, i) => ({
      name: `file-${String(i).padStart(3, '0')}.txt`,
      kind: 'file' as const,
    }))
    act(() => {
      lazyScrollModel.index.setLazyDirectoryState('', { status: 'loaded', entries: manyFiles })
      lazyScrollModel.notifyIndexChange()
    })
    expect(scroller.scrollTop).toBe(800)

    // Dropping a.txt and b.txt onto an unopened lazy folder containing b.txt awaits its listing and aborts before moving a.txt.
    const lazyMoveCalls: { from: string; to: string }[] = []
    const onLazyMoveError = vi.fn()
    const lazyDirs = createLazyDirectorySlots()
    const lazyMoveAdapter = createTestFileSystemAdapter({
      workspaceId: 'lazy-move-preflight',
      listFiles: async () => ['a.txt', 'b.txt', 'unopened/b.txt'],
      readText: async () => undefined,
      size: async () => undefined,
      move: async (moves) => {
        lazyMoveCalls.push(...moves)
        return { status: 'completed' }
      },
      lazy: {
        getDirectoryState: lazyDirs.getDirectoryState,
        async loadDirectory(dirPath) {
          if (dirPath === '') {
            lazyDirs.set('', {
              status: 'loaded',
              entries: [
                { name: 'unopened', kind: 'directory' },
                { name: 'a.txt', kind: 'file' },
                { name: 'b.txt', kind: 'file' },
              ],
            })
            return
          }
          if (dirPath === 'unopened') {
            lazyDirs.set('unopened', {
              status: 'loaded',
              entries: [{ name: 'b.txt', kind: 'file' }],
            })
          }
        },
        subscribeInvalidation: () => () => {},
      },
    })
    const lazyMoveModel = new FileTreeModel()
    const lazyMoveHost = mount(
      <FileTreeView model={lazyMoveModel} adapter={lazyMoveAdapter} onError={onLazyMoveError} />,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      lazyMoveModel.setSelectedPaths(['a.txt', 'b.txt'], {
        focusedPath: 'a.txt',
        modality: 'pointer',
      })
    })
    const lazyARow = lazyMoveHost.querySelector<HTMLElement>('[data-testid="wb-tree-row-a.txt"]')
    const unopenedRow = lazyMoveHost.querySelector<HTMLElement>(
      '[data-testid="wb-tree-row-unopened"]',
    )
    const lazyStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(lazyStart, 'dataTransfer', { value: dt })
    const lazyDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(lazyDrop, 'dataTransfer', { value: dt })
    await act(async () => {
      lazyARow?.dispatchEvent(lazyStart)
      unopenedRow?.dispatchEvent(lazyDrop)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(lazyMoveCalls).toEqual([])
    expect(onLazyMoveError).toHaveBeenCalledTimes(1)
    expect(lazyMoveModel.index.hasPath('a.txt')).toBe(true)
    expect(lazyMoveModel.index.hasPath('unopened/a.txt')).toBe(false)

    // Clamped initialScrollTop finalizes once initial lazy load settles and does not jump on later expansion.
    const clampedScrollChanges: number[] = []
    const clampedDirs = createLazyDirectorySlots()
    let resolveClampedRoot!: () => void
    const clampedRootReady = new Promise<void>((resolve) => {
      resolveClampedRoot = resolve
    })
    const clampedAdapter = createTestFileSystemAdapter({
      workspaceId: 'clamped-scroll',
      readText: async () => undefined,
      size: async () => undefined,
      lazy: {
        getDirectoryState: clampedDirs.getDirectoryState,
        async loadDirectory(dirPath) {
          const slot = clampedDirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = { status: 'loading' }
            slot.notify()
            await clampedRootReady
            slot.state = {
              status: 'loaded',
              entries: [
                { name: 'big', kind: 'directory' },
                { name: 'small.txt', kind: 'file' },
              ],
            }
          } else if (dirPath === 'big') {
            slot.state = { status: 'loaded', entries: manyFiles }
          }
          slot.notify()
        },
        subscribeInvalidation: () => () => {},
      },
    })
    const clampedModel = new FileTreeModel()
    const clampedHost = mount(
      <FileTreeView
        model={clampedModel}
        adapter={clampedAdapter}
        rowHeight={26}
        initialScrollTop={800}
        onScrollTopChange={(top) => clampedScrollChanges.push(top)}
      />,
    )
    const clampedScroller = clampedHost.querySelector<HTMLDivElement>('[data-wb-tree-scroller]')!
    let clampedTop = 0
    Object.defineProperty(clampedScroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(clampedScroller, 'scrollHeight', {
      get: () => clampedModel.getSnapshot().rows.length * 26,
      configurable: true,
    })
    Object.defineProperty(clampedScroller, 'scrollTop', {
      get: () => clampedTop,
      set: (value: number) => {
        const max = Math.max(0, clampedModel.getSnapshot().rows.length * 26 - 400)
        clampedTop = Math.max(0, Math.min(value, max))
      },
      configurable: true,
    })
    expect(clampedScrollChanges).toEqual([])
    await act(async () => {
      resolveClampedRoot()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(clampedScroller.scrollTop).toBe(0)
    expect(clampedScrollChanges).toEqual([0])

    // Later folder expansion must NOT jump scrollTop back to 800.
    await act(async () => {
      clampedModel.setExpanded('big', true)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(clampedScroller.scrollTop).toBe(0)

    // Collapsed ancestor "outer" with saved nested "outer/inner" must not keep initial scroll pending.
    const nestedScrollChanges: number[] = []
    const nestedDirs = createLazyDirectorySlots()
    let resolveNestedRoot!: () => void
    const nestedRootReady = new Promise<void>((resolve) => {
      resolveNestedRoot = resolve
    })
    const nestedAdapter = createTestFileSystemAdapter({
      workspaceId: 'nested-scroll',
      readText: async () => undefined,
      size: async () => undefined,
      lazy: {
        getDirectoryState: nestedDirs.getDirectoryState,
        async loadDirectory(dirPath) {
          const slot = nestedDirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = { status: 'loading' }
            slot.notify()
            await nestedRootReady
            slot.state = {
              status: 'loaded',
              entries: [{ name: 'outer', kind: 'directory' }],
            }
          } else if (dirPath === 'outer') {
            slot.state = {
              status: 'loaded',
              entries: [{ name: 'inner', kind: 'directory' }],
            }
          } else if (dirPath === 'outer/inner') {
            slot.state = { status: 'loaded', entries: manyFiles }
          }
          slot.notify()
        },
        subscribeInvalidation: () => () => {},
      },
    })
    const nestedModel = new FileTreeModel({ initialExpanded: ['outer/inner'] })
    const nestedHost = mount(
      <FileTreeView
        model={nestedModel}
        adapter={nestedAdapter}
        rowHeight={26}
        initialScrollTop={800}
        onScrollTopChange={(top) => nestedScrollChanges.push(top)}
      />,
    )
    const nestedScroller = nestedHost.querySelector<HTMLDivElement>('[data-wb-tree-scroller]')!
    let nestedTop = 0
    Object.defineProperty(nestedScroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(nestedScroller, 'scrollHeight', {
      get: () => nestedModel.getSnapshot().rows.length * 26,
      configurable: true,
    })
    Object.defineProperty(nestedScroller, 'scrollTop', {
      get: () => nestedTop,
      set: (value: number) => {
        const max = Math.max(0, nestedModel.getSnapshot().rows.length * 26 - 400)
        nestedTop = Math.max(0, Math.min(value, max))
      },
      configurable: true,
    })
    await act(async () => {
      resolveNestedRoot()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(nestedScrollChanges).toEqual([0])
    await act(async () => {
      nestedModel.setExpanded('outer', true)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(nestedScroller.scrollTop).toBe(0)
  })

  it('loads unopened lazy ancestors before starting rename on a filtered result', async () => {
    const dirs = createLazyDirectorySlots()
    const loadedDirs: string[] = []
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-lazy-rename',
      listFiles: async () => ['closed/sub/needle.txt'],
      lazy: {
        getDirectoryState: dirs.getDirectoryState,
        async loadDirectory(dirPath) {
          loadedDirs.push(dirPath)
          const slot = dirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = { status: 'loaded', entries: [{ name: 'closed', kind: 'directory' }] }
          } else if (dirPath === 'closed') {
            slot.state = { status: 'loaded', entries: [{ name: 'sub', kind: 'directory' }] }
          } else if (dirPath === 'closed/sub') {
            slot.state = { status: 'loaded', entries: [{ name: 'needle.txt', kind: 'file' }] }
          }
          slot.notify()
        },
        subscribeInvalidation: () => () => {},
      },
    })

    const model = new FileTreeModel()
    const handleRef = { current: null as FileTreeViewHandle | null }
    const host = mount(<FileTreeView model={model} adapter={adapter} ref={handleRef} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Filter finds closed/sub/needle.txt without opening closed or closed/sub.
    await act(async () => {
      model.setFilter('needle')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.index.hasPath('closed/sub/needle.txt')).toBe(false)
    const needleRow = host.querySelector<HTMLElement>(
      '[data-testid="wb-tree-row-closed/sub/needle.txt"]',
    )
    expect(needleRow).not.toBeNull()

    // Pressing F2 loads unopened ancestors, clears filter, expands ancestors, and opens inline rename.
    act(() => {
      model.select('closed/sub/needle.txt', 'replace', 'keyboard')
    })
    await act(async () => {
      needleRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadedDirs).toContain('closed')
    expect(loadedDirs).toContain('closed/sub')
    expect(model.getSnapshot().filter).toBe('')
    expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'closed/sub/needle.txt' })
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).not.toBeNull()

    // Also verify handleRef.startRename on the loaded path.
    act(() => {
      model.setDraft(undefined)
    })
    act(() => {
      handleRef.current?.startRename('closed/sub/needle.txt')
    })
    expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'closed/sub/needle.txt' })
  })

  it('revalidates stale lazy ancestors before rename and cancels pending rename when context-menu create starts', async () => {
    const dirs = createLazyDirectorySlots()
    const invalidationListeners = new Set<
      (event: {
        readonly directories: readonly string[]
        readonly reset: boolean
        readonly operations: LazyInvalidationEvent['operations']
      }) => void
    >()
    let staleDeleted = false
    let holdSlowLoad: (() => void) | null = null
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-stale-rename',
      listFiles: async () => (staleDeleted ? [] : ['closed/ghost.txt', 'slow/file.txt']),
      lazy: {
        getDirectoryState: dirs.getDirectoryState,
        async loadDirectory(dirPath) {
          const slot = dirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = {
              status: 'loaded',
              entries: [
                { name: 'closed', kind: 'directory' },
                { name: 'slow', kind: 'directory' },
              ],
            }
          } else if (dirPath === 'closed') {
            slot.state = {
              status: 'loaded',
              entries: staleDeleted ? [] : [{ name: 'ghost.txt', kind: 'file' }],
            }
          } else if (dirPath === 'slow') {
            await new Promise<void>((resolve) => {
              holdSlowLoad = resolve
            })
            slot.state = { status: 'loaded', entries: [{ name: 'file.txt', kind: 'file' }] }
          }
          slot.notify()
        },
        subscribeInvalidation(listener) {
          invalidationListeners.add(listener)
          return () => invalidationListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({ initialExpanded: ['closed'] })
    const handleRef = { current: null as FileTreeViewHandle | null }
    const host = mount(
      <WorkbenchPortalProvider>
        <FileTreeView model={model} adapter={adapter} ref={handleRef} />
      </WorkbenchPortalProvider>,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.index.hasPath('closed/ghost.txt')).toBe(true)

    // Collapse closed, invalidate it while file was deleted on disk, then attempt rename -> must not open draft.
    act(() => {
      model.setExpanded('closed', false)
      staleDeleted = true
      for (const listener of invalidationListeners) {
        listener({ directories: ['closed'], reset: false, operations: [] })
      }
    })
    await act(async () => {
      handleRef.current?.startRename('closed/ghost.txt')
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.getSnapshot().draft).toBeUndefined()

    // Start pending lazy rename on unloaded slow/file.txt, then trigger context-menu New file on closed.
    act(() => {
      handleRef.current?.startRename('slow/file.txt')
    })
    const closedRow = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-closed"]')!
    act(() => {
      closedRow.focus()
    })
    await act(async () => {
      closedRow.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }),
      )
      await Promise.resolve()
    })
    const newFileItem = document.querySelector<HTMLElement>('[data-testid="wb-tree-ctx-new-file"]')!
    act(() => {
      newFileItem.click()
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(model.getSnapshot().draft).toEqual({ mode: 'create', kind: 'file', parent: 'closed' })

    // Resolving the earlier pending rename load must NOT overwrite the newer create draft.
    await act(async () => {
      holdSlowLoad?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.getSnapshot().draft).toEqual({ mode: 'create', kind: 'file', parent: 'closed' })
  })

  it('loads nested initialExpanded lazy directories top-down after root resolves without dropping children as stale', async () => {
    const dirs = createLazyDirectorySlots()
    const rootDeferred = Promise.withResolvers<void>()
    const loadOrder: string[] = []
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-reload-race',
      listFiles: async () => ['area/inner/new.txt'],
      lazy: {
        getDirectoryState: dirs.getDirectoryState,
        async loadDirectory(dirPath) {
          loadOrder.push(dirPath)
          const slot = dirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = { status: 'loading' }
            slot.notify()
            await rootDeferred.promise
            slot.state = { status: 'loaded', entries: [{ name: 'area', kind: 'directory' }] }
          } else if (dirPath === 'area') {
            slot.state = { status: 'loaded', entries: [{ name: 'inner', kind: 'directory' }] }
          } else if (dirPath === 'area/inner') {
            slot.state = { status: 'loaded', entries: [{ name: 'new.txt', kind: 'file' }] }
          }
          slot.notify()
        },
        subscribeInvalidation: () => () => {},
      },
    })

    const model = new FileTreeModel({
      compactFolders: true,
      initialExpanded: ['area', 'area/inner'],
    })
    const host = mount(<FileTreeView model={model} adapter={adapter} />)

    // Before root finishes, nested directories must not be loaded prematurely against an empty root.
    expect(loadOrder).toEqual([''])

    await act(async () => {
      rootDeferred.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(loadOrder).toEqual(['', 'area', 'area/inner'])
    expect(host.querySelector('[data-testid="wb-tree-row-area/inner/new.txt"]')).not.toBeNull()
  })

  it('force-reloads preloaded nested expanded directories after a lazy reset invalidation', async () => {
    const dirs = createLazyDirectorySlots()
    const invalidationListeners = new Set<
      (event: {
        readonly directories: readonly string[]
        readonly reset: boolean
        readonly operations: LazyInvalidationEvent['operations']
      }) => void
    >()
    let phase: 'before' | 'after' = 'before'
    const reloaded: string[] = []

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-reset-nested',
      listFiles: async () => [phase === 'before' ? 'area/inner/old.txt' : 'area/inner/fresh.txt'],
      lazy: {
        getDirectoryState: dirs.getDirectoryState,
        async loadDirectory(dirPath) {
          if (phase === 'after') reloaded.push(dirPath)
          const slot = dirs.slot(dirPath)
          if (dirPath === '') {
            slot.state = { status: 'loaded', entries: [{ name: 'area', kind: 'directory' }] }
          } else if (dirPath === 'area') {
            slot.state = { status: 'loaded', entries: [{ name: 'inner', kind: 'directory' }] }
          } else if (dirPath === 'area/inner') {
            slot.state = {
              status: 'loaded',
              entries: [{ name: phase === 'before' ? 'old.txt' : 'fresh.txt', kind: 'file' }],
            }
          }
          slot.notify()
        },
        subscribeInvalidation(listener) {
          invalidationListeners.add(listener)
          return () => invalidationListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel({
      compactFolders: true,
      initialExpanded: ['area', 'area/inner'],
    })
    const host = mount(<FileTreeView model={model} adapter={adapter} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(host.querySelector('[data-testid="wb-tree-row-area/inner/old.txt"]')).not.toBeNull()

    phase = 'after'
    await act(async () => {
      for (const listener of invalidationListeners) {
        listener({ directories: [], reset: true, operations: [] })
      }
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(reloaded).toEqual(['', 'area', 'area/inner'])
    expect(host.querySelector('[data-testid="wb-tree-row-area/inner/fresh.txt"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="wb-tree-row-area/inner/old.txt"]')).toBeNull()
  })

  it('keeps pending lazy rename active when parent re-renders with a fresh inline onError callback', async () => {
    const { adapter, getClosedLoads, resolveClosed } = createDeferredClosedDirAdapter()
    const model = new FileTreeModel({ compactFolders: true })
    const handleRef: { current: FileTreeViewHandle | null } = { current: null }
    const firstOnError = vi.fn()
    const secondOnError = vi.fn()

    const host = mount(
      <FileTreeView model={model} adapter={adapter} ref={handleRef} onError={firstOnError} />,
    )
    await act(async () => {
      await Promise.resolve()
      model.setFilter('needle')
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      handleRef.current?.startRename('closed/needle.txt')
      await Promise.resolve()
    })
    expect(getClosedLoads()).toBe(1)

    // Re-rendering with a distinct onError callback mid-load must not cancel or restart rename loading.
    act(() =>
      rerender(
        <FileTreeView model={model} adapter={adapter} ref={handleRef} onError={secondOnError} />,
      ),
    )
    expect(getClosedLoads()).toBe(1)

    await act(async () => {
      resolveClosed()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getClosedLoads()).toBe(1)
    expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'closed/needle.txt' })
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).not.toBeNull()
  })

  it('preserves DOM focus on a filtered lazy row across background invalidations', async () => {
    const { adapter, emitInvalidation, resolveNextListFiles, resolveRootReload } =
      createInvalidatingFilterAdapter()
    const model = new FileTreeModel({ compactFolders: true })
    const host = mount(<FileTreeView model={model} adapter={adapter} />)

    await act(async () => {
      await Promise.resolve()
      model.setFilter('needle')
      await Promise.resolve()
      await Promise.resolve()
    })

    const rowEl = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-closed/needle.txt"]')
    expect(rowEl).not.toBeNull()
    act(() => {
      rowEl?.focus()
    })
    expect(document.activeElement).toBe(rowEl)

    // Background root invalidation while listFiles() and root reload are pending must keep focus on the row.
    await act(async () => {
      emitInvalidation({ directories: [''], reset: false, operations: [] })
      await Promise.resolve()
    })
    expect(host.querySelector('[data-testid="wb-tree-row-closed/needle.txt"]')).toBe(rowEl)
    expect(document.activeElement).toBe(rowEl)

    await act(async () => {
      resolveNextListFiles(['closed/needle.txt', 'closed/needle-two.txt'])
      resolveRootReload()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(host.querySelector('[data-testid="wb-tree-row-closed/needle-two.txt"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="wb-tree-row-closed/needle.txt"]')).toBe(rowEl)
    expect(document.activeElement).toBe(rowEl)
  })

  it('preserves DOM focus on a surviving empty directory while root reloads under a filter', async () => {
    const { adapter, emitInvalidation, resolveNextListFiles, resolveRootReload } =
      createInvalidatingFilterAdapter()
    const model = new FileTreeModel({ compactFolders: true })
    const host = mount(<FileTreeView model={model} adapter={adapter} />)

    await act(async () => {
      await Promise.resolve()
      model.setFilter('needle')
      await Promise.resolve()
      await Promise.resolve()
    })

    const emptyDirEl = host.querySelector<HTMLElement>('[data-testid="wb-tree-row-needle-empty"]')
    expect(emptyDirEl).not.toBeNull()
    act(() => {
      emptyDirEl?.focus()
    })
    expect(document.activeElement).toBe(emptyDirEl)

    await act(async () => {
      emitInvalidation({ directories: [''], reset: false, operations: [] })
      await Promise.resolve()
    })
    expect(host.querySelector('[data-testid="wb-tree-row-needle-empty"]')).toBe(emptyDirEl)
    expect(document.activeElement).toBe(emptyDirEl)

    await act(async () => {
      resolveNextListFiles(['closed/needle.txt'])
      resolveRootReload()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(host.querySelector('[data-testid="wb-tree-row-needle-empty"]')).toBe(emptyDirEl)
    expect(document.activeElement).toBe(emptyDirEl)
  })

  it('returns filter-bar ArrowDown focus to the focused entry when visible and falls back to the first entry when filtered out', () => {
    const model = new FileTreeModel({
      paths: ['alpha.ts', 'beta.ts', 'gamma.ts'],
    })
    const host = mount(<FileTreeView model={model} showFilter />)
    act(() => {
      model.select('beta.ts', 'replace', 'keyboard')
    })
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Filter files"]')!
    act(() => {
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(model.getSnapshot().focusedPath).toBe('beta.ts')
    expect(document.activeElement).toBe(host.querySelector('[data-testid="wb-tree-row-beta.ts"]'))

    // Filter out beta.ts so only gamma.ts remains; ArrowDown falls back to the first visible entry.
    act(() => {
      model.setFilter('gamma')
    })
    act(() => {
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(model.getSnapshot().focusedPath).toBe('gamma.ts')
    expect(document.activeElement).toBe(host.querySelector('[data-testid="wb-tree-row-gamma.ts"]'))

    // Escape on a populated filter clears it first (keeping focus in the input); Escape on an empty filter returns focus to the visible focused row.
    act(() => {
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(model.getSnapshot().filter).toBe('')
    expect(document.activeElement).toBe(input)

    act(() => {
      model.select('beta.ts', 'replace', 'keyboard')
    })
    act(() => {
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(model.getSnapshot().focusedPath).toBe('beta.ts')
    expect(document.activeElement).toBe(host.querySelector('[data-testid="wb-tree-row-beta.ts"]'))
  })

  it('preserves restored scrollTop across a background reset invalidation reload', async () => {
    const manyFiles = Array.from({ length: 100 }, (_, i) => ({
      name: `file-${String(i).padStart(3, '0')}.txt`,
      kind: 'file' as const,
    }))
    const rootState = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const invListeners = new Set<(event: LazyInvalidationEvent) => void>()
    let resolveReload: (() => void) | undefined
    let loadCalls = 0

    const adapter = createTestFileSystemAdapter({
      workspaceId: 'ws-scroll-reset',
      listFiles: async () => manyFiles.map((f) => f.name),
      readText: async () => undefined,
      async createFile() {},
      async createDirectory() {},
      async move() {
        return { status: 'completed' }
      },
      async remove() {},
      lazy: {
        getDirectoryState: () => rootState,
        loadDirectory: async () => {
          loadCalls += 1
          if (loadCalls === 1) {
            rootState.set({ status: 'loaded', entries: manyFiles })
            return
          }
          await new Promise<void>((resolve) => {
            resolveReload = resolve
          })
          rootState.set({ status: 'loaded', entries: manyFiles.slice() })
        },
        subscribeInvalidation: (listener) => {
          invListeners.add(listener)
          return () => invListeners.delete(listener)
        },
      },
    })

    const model = new FileTreeModel()
    const scrollChanges: number[] = []
    const host = mount(
      <FileTreeView
        model={model}
        adapter={adapter}
        rowHeight={26}
        initialScrollTop={800}
        onScrollTopChange={(top) => scrollChanges.push(top)}
      />,
    )
    const scroller = host.querySelector<HTMLDivElement>('[data-wb-tree-scroller]')!
    let currentTop = 0
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => model.getSnapshot().rows.length * 26,
      configurable: true,
    })
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (value: number) => {
        const max = Math.max(0, model.getSnapshot().rows.length * 26 - 400)
        currentTop = Math.max(0, Math.min(value, max))
      },
      configurable: true,
    })

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.getSnapshot().rows.length).toBe(100)
    expect(scroller.scrollTop).toBe(800)

    // Fire a background reset invalidation (e.g., file watcher first-open resync): rows stay mounted so scrollHeight never collapses.
    act(() => {
      for (const listener of invListeners) {
        listener({ directories: [], reset: true, operations: [] })
      }
    })
    expect(model.getSnapshot().rows.length).toBe(100)
    expect(scroller.scrollHeight).toBe(2600)
    expect(scroller.scrollTop).toBe(800)

    await act(async () => {
      resolveReload?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(model.getSnapshot().rows.length).toBe(100)
    expect(scroller.scrollTop).toBe(800)
    expect(scrollChanges).not.toContain(0)
  })

  it('keeps the latest DOM sticky push-up across batched scrolls that change the sticky stack', () => {
    const model = new FileTreeModel({
      paths: ['a/1.txt', 'b/1.txt', 'c/1.txt', 'd/1.txt', 'e/1.txt'],
      initialExpanded: ['a', 'b', 'c', 'd', 'e'],
    })
    const host = mount(<FileTreeView model={model} rowHeight={26} />)
    const scroller = host.querySelector<HTMLDivElement>('[data-wb-tree-scroller]')!
    let currentTop = 0
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => currentTop,
      set: (value: number) => {
        currentTop = value
      },
      configurable: true,
    })

    // First mount sticky folder [a] (row 1 is a/1.txt, row 2 is b).
    act(() => {
      scroller.scrollTop = 26
      scroller.dispatchEvent(new Event('scroll'))
    })
    const overlay = host.querySelector<HTMLDivElement>('[data-wb-tree-sticky]')!
    expect(overlay.querySelector('[data-wb-sticky-path="a"]')).not.toBeNull()
    expect(overlay.style.transform).toBe('')

    // Batch two scrolls into folder [b] (row 3 is b/1.txt at y=78, row 4 is c at y=104):
    // scroll 1 enters [b] with pushUp=5, scroll 2 advances pushUp=14 before React commits.
    act(() => {
      scroller.scrollTop = 83
      scroller.dispatchEvent(new Event('scroll'))
      scroller.scrollTop = 92
      scroller.dispatchEvent(new Event('scroll'))
    })

    const updatedOverlay = host.querySelector<HTMLDivElement>('[data-wb-tree-sticky]')!
    expect(updatedOverlay.querySelector('[data-wb-sticky-path="b"]')).not.toBeNull()
    expect(updatedOverlay.style.transform).toBe('translateY(-14px)')
  })
})
