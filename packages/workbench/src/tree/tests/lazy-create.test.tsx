import { act, createRef, StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  DirectoryLoadState,
  LazyInvalidationEvent,
  OptimisticTreeMutation,
} from '../../core/index'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount, rerender, unmountMounted } from '../../tests/mount'
import { bindFileSystemAdapter, FileTreeModel } from '../model'
import { FileTreeView, type FileTreeViewHandle } from '../react'
import { createTestFileSystemAdapter } from './fixtures'

afterEach(() => {
  cleanupMounted()
  vi.restoreAllMocks()
})

const parent = 'src/deep'
const match = 'src/deep/needle.txt'
const folder = { name: 'deep', kind: 'directory' } as const
const listing: DirectoryLoadState = { status: 'loaded', entries: [folder] }

async function searchTree() {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280)
  const model = new FileTreeModel()
  const ref = createRef<FileTreeViewHandle>()
  const onCreate = vi.fn()
  const onError = vi.fn()
  const writable = createSubscribable(true)
  const src = Promise.withResolvers<DirectoryLoadState>()
  const deep = Promise.withResolvers<void>()
  const loads: string[] = []
  const root = createSubscribable<DirectoryLoadState>({
    status: 'loaded',
    entries: [
      { name: 'src', kind: 'directory' },
      { name: 'needle.md', kind: 'file' },
    ],
  })
  const outer = createSubscribable<DirectoryLoadState>({ status: 'idle' })
  const inner = createSubscribable<DirectoryLoadState>({ status: 'idle' })
  const slots = new Map([
    ['', root],
    ['src', outer],
    [parent, inner],
  ])
  const invalidations = new Set<(event: LazyInvalidationEvent) => void>()
  const adapter = createTestFileSystemAdapter({
    workspaceId: 'lazy-create',
    writable,
    listFiles: async () => [match, 'needle.md'],
    lazy: {
      getDirectoryState: (dir) => slots.get(dir)!,
      async loadDirectory(dir) {
        loads.push(dir)
        if (dir === 'src') return outer.set(await src.promise)
        await deep.promise
        inner.set({ status: 'loaded', entries: [{ name: 'needle.txt', kind: 'file' }] })
      },
      subscribeInvalidation(listener) {
        invalidations.add(listener)
        return () => void invalidations.delete(listener)
      },
    },
  })
  const view = (readOnly = false) => (
    <StrictMode>
      <FileTreeView {...{ model, adapter, ref, readOnly, onCreate, onError }} />
    </StrictMode>
  )
  const host = mount(view())
  await act(async () => model.setFilter('needle'))
  expect(model.index.hasPath(parent)).toBe(false)
  expect(model.getEntryKind(parent)).toBe('directory')

  async function choose(path: string, action: string) {
    const row = host.querySelector<HTMLElement>(`[data-testid="wb-tree-row-${path}"]`)!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    })
    await act(async () => {
      host.querySelector<HTMLElement>(`[data-testid="wb-tree-ctx-${action}"]`)!.click()
    })
  }
  const finish = async (state = listing) => {
    await act(async () => {
      src.resolve(state)
      deep.resolve()
    })
  }
  return {
    model,
    adapter,
    ref,
    view,
    host,
    choose,
    finish,
    writable,
    loads,
    src,
    deep,
    invalidations,
    onCreate,
    onError,
  }
}

it.each([
  [match, 'new-file', 'file'],
  [parent, 'new-folder', 'directory'],
] as const)(
  'creates from %s using %s after confirming the folder and siblings',
  async (path, action, kind) => {
    const { model, host, choose, loads, src, deep, onCreate, onError } = await searchTree()
    await choose(path, action)
    await act(async () => src.resolve(listing))
    expect(loads).toEqual(['src', parent])
    expect(model.getSnapshot().filter).toBe('needle')
    expect(model.getSnapshot().draft).toBeUndefined()
    await act(async () => deep.resolve())
    expect(model.getSnapshot().filter).toBe('')
    expect(model.getSnapshot().draft).toEqual({ mode: 'create', parent, kind, text: '' })
    const input = host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')!
    expect(document.activeElement).toBe(input)
    act(() => {
      input.value = 'new-name'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onCreate).toHaveBeenCalledExactlyOnceWith(parent, kind, 'new-name')
    expect(onError).not.toHaveBeenCalled()
  },
)

it.each([
  { status: 'loaded', entries: [] },
  { status: 'loaded', entries: [{ name: 'deep', kind: 'file' }] },
  { status: 'error', message: 'offline', retryable: true },
] satisfies DirectoryLoadState[])(
  'rejects a stale result or failed listing (%j)',
  async (state) => {
    const { model, choose, finish, loads, onError } = await searchTree()
    await choose(match, 'new-file')
    await finish(state)
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(parent),
      expect.any(Error),
    )
    expect(loads).toEqual(['src'])
    expect(model.index.getKind(parent)).not.toBe('directory')
    expect(model.getSnapshot().filter).toBe('needle')
    expect(model.getSnapshot().draft).toBeUndefined()
    expect(model.getExpandedPaths()).toEqual([])
  },
)

it('rejects a folder invalidated while loading its children', async () => {
  const { model, choose, src, deep, invalidations, onError, loads } = await searchTree()
  await choose(parent, 'new-folder')
  await act(async () => src.resolve(listing))
  expect(loads).toEqual(['src', parent])
  await act(async () => {
    for (const notify of invalidations)
      notify({ directories: ['src'], reset: false, operations: [] })
    deep.resolve()
  })
  expect(model.getSnapshot().draft).toBeUndefined()
  expect(model.getSnapshot().filter).toBe('needle')
  expect(onError).toHaveBeenCalledTimes(1)
})

it.each([
  ['a new folder', { kind: 'create', path: 'needles', entryKind: 'directory' }],
  [
    'a renamed folder',
    { kind: 'move', moves: [{ from: 'src', to: 'needles', entryKind: 'directory' }] },
  ],
] satisfies [string, OptimisticTreeMutation][])(
  'creates inside %s that is still being saved',
  async (_title, edit) => {
    const { model, ref, loads, onError } = await searchTree()
    act(() => void model.beginOptimistic([edit]))
    expect(model.index.getConfirmedKind('needles')).toBeUndefined()
    await act(async () => ref.current!.startCreate('needles', 'file'))
    expect(onError).not.toHaveBeenCalled()
    expect(model.getSnapshot().filter).toBe('')
    expect(model.getSnapshot().draft).toEqual({
      mode: 'create',
      parent: 'needles',
      kind: 'file',
      text: '',
    })
    expect(loads).toEqual([])
  },
)

it('lets a newer lazy rename win even if the user finishes it before the create load', async () => {
  const { model, ref, choose, loads, finish, onError } = await searchTree()
  await choose(parent, 'new-folder')
  expect(loads).toEqual(['src'])
  await act(async () => ref.current!.startRename('needle.md'))
  expect(model.getSnapshot().draft).toEqual({
    mode: 'rename',
    path: 'needle.md',
    text: 'needle.md',
  })
  act(() => model.setDraft(undefined))
  await finish()
  expect(loads).toEqual(['src'])
  expect(model.getSnapshot().draft).toBeUndefined()
  expect(onError).not.toHaveBeenCalled()
})

it('keeps only the latest create request when both need the same listing', async () => {
  const { model, ref, choose, finish, loads } = await searchTree()
  await act(async () => ref.current!.startCreate('src/unknown', 'file'))
  expect(loads).toEqual([])
  await choose(match, 'new-file')
  await act(async () => ref.current!.startCreate(parent, 'directory'))
  await finish()
  expect(model.getSnapshot().draft).toEqual({ mode: 'create', kind: 'directory', parent, text: '' })
  expect(loads).toEqual(['src', parent])
})

it.each(['new file', 'rename'])(
  'replaces a name field that a filter hid when opening a %s',
  async (next) => {
    const { model, ref, host, choose, finish, onError } = await searchTree()
    act(() => model.setFilter(''))
    await act(async () => ref.current!.startRename('needle.md'))
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).not.toBeNull()
    await act(async () => ref.current!.openFilter('needle.txt'))
    expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).toBeNull()

    if (next === 'rename') await act(async () => ref.current!.startRename(match))
    else await choose(match, 'new-file')
    await finish()
    expect(model.getSnapshot().draft).toEqual(
      next === 'rename'
        ? { mode: 'rename', path: match, text: 'needle.txt' }
        : { mode: 'create', parent, kind: 'file', text: '' },
    )
    expect(onError).not.toHaveBeenCalled()
  },
)

it('keeps a visible name field when a filtered create starts', async () => {
  const { model, ref, host, finish } = await searchTree()
  act(() => model.setFilter(''))
  await act(async () => ref.current!.startRename('needle.md'))
  await act(async () => model.setFilter('needle'))
  const input = host.querySelector('[data-testid="wb-tree-inline-input"]')
  expect(input).not.toBeNull()
  await act(async () => ref.current!.startCreate(parent, 'file'))
  await finish()
  expect(host.querySelector('[data-testid="wb-tree-inline-input"]')).toBe(input)
  expect(model.getSnapshot().draft).toEqual({
    mode: 'rename',
    path: 'needle.md',
    text: 'needle.md',
  })
})

it('does not publish a draft after unmount even when the model stays bound', async () => {
  const { model, adapter, choose, finish, loads, onError } = await searchTree()
  const shared = bindFileSystemAdapter(model, adapter)
  try {
    await choose(match, 'new-file')
    expect(loads).toEqual(['src'])
    act(unmountMounted)
    await finish()
    expect(model.index.getConfirmedKind(parent)).toBe('directory')
    expect(model.getSnapshot().draft).toBeUndefined()
    expect(model.getSnapshot().filter).toBe('needle')
    expect(onError).not.toHaveBeenCalled()
  } finally {
    shared.dispose()
  }
})

it.each(['readOnly', 'permission', 'filter', 'draft', 'selection', 'focus'])(
  'drops a pending create after %s',
  async (reason) => {
    const { model, ref, view, writable, finish, loads, onError } = await searchTree()
    await act(async () => ref.current!.startCreate(parent, 'file'))
    expect(loads).toEqual(['src'])
    act(() => {
      if (reason === 'selection') model.select('needle.md')
      if (reason === 'focus') ref.current!.focusPath('needle.md')
      if (reason === 'readOnly') rerender(view(true))
      if (reason === 'permission') writable.set(false)
      if (reason === 'filter') model.setFilter('other')
      if (reason === 'draft')
        model.setDraft({ mode: 'rename', path: 'needle.md', text: 'needle.md' })
    })
    act(() => writable.set(true))
    const { filter, draft } = model.getSnapshot()
    await finish()
    expect(loads).toEqual(['src'])
    expect(model.getSnapshot().filter).toBe(filter)
    expect(model.getSnapshot().draft).toEqual(draft)
    expect(onError).not.toHaveBeenCalled()
  },
)
