import { act, createRef, StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryLoadState, IndexedTreeSnapshot, TreeEditResult } from '../../core/index'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount } from '../../tests/mount'
import { FileTreeModel, prepareFileTreeInput } from '../index'
import { FileTreeView, type FileTreeViewHandle, type FileTreeViewProps } from '../react'
import { createTestFileSystemAdapter } from './fixtures'

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280)
})

afterEach(() => {
  cleanupMounted()
  vi.restoreAllMocks()
})

const FIELD = '[data-testid="wb-tree-inline-input"]'
const TREE = '[data-wb-tree-scroller]'
const FILTER = '[aria-label="Filter files"]'
const EDITOR = '[data-testid="editor"]'
const row = (path: string) => `[data-path="${path}"]`

function show(tree: ReactNode): HTMLElement {
  return mount(
    <StrictMode>
      {tree}
      <textarea data-testid='editor' />
    </StrictMode>,
  )
}

function find(host: HTMLElement, selector: string): HTMLElement {
  const element = host.querySelector<HTMLElement>(selector)
  if (!element) throw new Error(`Missing ${selector}`)
  return element
}

function focus(host: HTMLElement, selector: string): void {
  act(() => find(host, selector).focus())
}

function press(target: Element, key: string): void {
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
}

function type(host: HTMLElement, name: string): HTMLInputElement {
  const input = find(host, FIELD) as HTMLInputElement
  expect(document.activeElement).toBe(input)
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  return input
}

function rename(host: HTMLElement, path: string, name: string): HTMLInputElement {
  focus(host, row(path))
  press(find(host, row(path)), 'F2')
  return type(host, name)
}

const openings = {
  'a new file': (view: FileTreeViewHandle, path: string) => view.startCreate(path, 'file'),
  'a new folder': (view: FileTreeViewHandle, path: string) => view.startCreate(path, 'directory'),
  'a rename': (view: FileTreeViewHandle, path: string) => view.startRename(path),
} as const

function expectFocus(host: HTMLElement, selector: string): void {
  const active = document.activeElement
  expect(active === find(host, selector), `focus is on ${active?.outerHTML.slice(0, 160)}`).toBe(
    true,
  )
}

/** Each way a host can show that `a.txt` is now `b.txt`. */
const publications = {
  move: (model: FileTreeModel) => {
    model.applyPatch({
      kind: 'move',
      baseRevision: 0,
      nextRevision: 1,
      moves: [{ from: 'a.txt', to: 'b.txt', entryKind: 'file' }],
    })
  },
  'prepared list': (model: FileTreeModel) =>
    model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'c.txt'])),
  snapshot: (model: FileTreeModel) => {
    model.replaceSnapshot({
      revision: 1,
      entries: ['b.txt', 'c.txt'].map((path) => ({ path, kind: 'file' as const })),
      loadedDirectoryPaths: new Set(['']),
    })
  },
  'removal, then addition': (model: FileTreeModel) => {
    act(() => model.replacePreparedInput(prepareFileTreeInput(['c.txt'])))
    act(() => model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'c.txt'])))
  },
  'addition, then removal': (model: FileTreeModel) => {
    act(() => model.replacePreparedInput(prepareFileTreeInput(['a.txt', 'b.txt', 'c.txt'])))
    act(() => model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'c.txt'])))
  },
} as const
type Publication = keyof typeof publications
const orders = ['before replying', 'after replying', 'inside the handler'] as const

/** What the user does while the host works, and who has focus once `a.txt` is `b.txt`. */
const meanwhile = {
  nothing: { act: () => {}, renamed: row('b.txt'), refused: row('a.txt') },
  'returns to the row': {
    act: (host: HTMLElement) => focus(host, row('a.txt')),
    renamed: row('b.txt'),
    refused: row('a.txt'),
  },
  'focuses another row': {
    act: (host: HTMLElement) => focus(host, row('c.txt')),
    renamed: row('c.txt'),
    refused: row('c.txt'),
  },
  'focuses the filter': {
    act: (host: HTMLElement) => focus(host, FILTER),
    renamed: FILTER,
    refused: FILTER,
  },
  'focuses an editor': {
    act: (host: HTMLElement) => focus(host, EDITOR),
    renamed: EDITOR,
    refused: EDITOR,
  },
  'types another name': {
    act: (host: HTMLElement) => void rename(host, 'c.txt', 'partial'),
    renamed: FIELD,
    refused: FIELD,
  },
} as const
type Meanwhile = keyof typeof meanwhile
const actions = Object.keys(meanwhile) as Meanwhile[]

function hostRename(onRename: (from: string, to: string) => void | Promise<void>) {
  const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
  const calls = vi.fn(onRename)
  const onError = vi.fn()
  const host = show(<FileTreeView model={model} onRename={calls} onError={onError} />)
  return { model, host, calls, onError }
}

function expectUnfinishedName(host: HTMLElement, model: FileTreeModel): void {
  expect((find(host, FIELD) as HTMLInputElement).value).toBe('partial')
  expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'c.txt' })
}

describe('focus after a delegated rename', () => {
  const cases = (Object.keys(publications) as Publication[]).flatMap((publication) =>
    orders.flatMap((order) => actions.map((action) => ({ publication, order, action }))),
  )
  // Nobody can act while the handler itself publishes.
  const possible = cases.filter(
    ({ order, action }) => order !== 'inside the handler' || action === 'nothing',
  )

  it.each(possible)(
    'success by $publication $order, user $action',
    async ({ publication, order, action }) => {
      const reply = Promise.withResolvers<void>()
      const { model, host, calls } = hostRename(() => {
        if (order === 'inside the handler') publications[publication](model)
        return reply.promise
      })
      press(rename(host, 'a.txt', 'b.txt'), 'Enter')
      meanwhile[action].act(host)
      if (order === 'before replying') act(() => publications[publication](model))
      await act(async () => reply.resolve())
      if (order === 'after replying') act(() => publications[publication](model))
      expectFocus(host, meanwhile[action].renamed)
      expect(calls).toHaveBeenCalledExactlyOnceWith('a.txt', 'b.txt')
      if (action === 'types another name') expectUnfinishedName(host, model)
      if (action === 'nothing') expect(model.getSnapshot().focusedPath).toBe('b.txt')
    },
  )

  it.each(actions)('refusal by a rejected promise, user %s', async (action) => {
    const reply = Promise.withResolvers<void>()
    const { model, host, calls, onError } = hostRename(() => reply.promise)
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    meanwhile[action].act(host)
    await act(async () => reply.reject(new Error('exists')))
    expectFocus(host, meanwhile[action].refused)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(calls).toHaveBeenCalledTimes(1)
    if (action === 'types another name') expectUnfinishedName(host, model)
  })

  it('refusal by an immediate throw', () => {
    const { host, onError } = hostRename(() => {
      throw new Error('exists')
    })
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    expectFocus(host, row('a.txt'))
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('follows the later of two renames even when the first reply is last', async () => {
    const replies = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let next = 0
    const { model, host } = hostRename(() => replies[next++]!.promise)
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    press(rename(host, 'c.txt', 'd.txt'), 'Enter')
    act(() => model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'd.txt'])))
    await act(async () => replies[1]!.resolve())
    await act(async () => replies[0]!.resolve())
    expectFocus(host, row('d.txt'))
  })

  it('leaves an empty page alone once the user clicked it', async () => {
    const reply = Promise.withResolvers<void>()
    const { model, host } = hostRename(() => reply.promise)
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    act(() => (document.activeElement as HTMLElement).blur())
    act(() => publications['prepared list'](model))
    await act(async () => reply.resolve())
    expect(document.activeElement).toBe(document.body)
  })
})

describe('focus after renaming a folder', () => {
  const cases = [
    // A replaced list closes the folders, so only the renamed one has a row.
    // [renamed folder, focused before, focused while waiting, row after a move, row after a list]
    ['a', undefined, undefined, 'n/b', 'n'],
    ['a', 'a/b/f.txt', undefined, 'n/b', 'n'],
    ['a', undefined, row('a/b'), 'n/b', 'n'],
    ['a/b', undefined, '[data-wb-drop-segment="a/b"]', 'a/n', 'a/n'],
    ['a', undefined, row('a/b/f.txt'), 'n/b/f.txt', 'n'],
  ] as const
  const all = cases.flatMap(([from, before, during, moved, listed]) =>
    (['move', 'list'] as const).flatMap((by) =>
      [true, false].map((early) => ({ from, before, during, moved, listed, by, early })),
    ),
  )

  it.each(all)(
    '$from by $by with $before then $during focused (acknowledged first: $early)',
    async ({ from, before, during, moved, listed, by, early }) => {
      const model = new FileTreeModel({ paths: ['a/b/f.txt'], initialExpanded: ['a', 'a/b'] })
      const ref = createRef<FileTreeViewHandle>()
      const reply = Promise.withResolvers<void>()
      const host = show(<FileTreeView model={model} ref={ref} onRename={() => reply.promise} />)
      if (before) focus(host, row(before))
      act(() => ref.current!.startRename(from))
      press(type(host, 'n'), 'Enter')
      if (during) focus(host, during)
      if (early) await act(async () => reply.resolve())
      const to = from === 'a' ? 'n' : 'a/n'
      act(() => {
        if (by === 'list') {
          model.replacePreparedInput(
            prepareFileTreeInput([`${to}${'a/b/f.txt'.slice(from.length)}`]),
          )
          return
        }
        model.applyPatch({
          kind: 'move',
          baseRevision: 0,
          nextRevision: 1,
          moves: [{ from, to, entryKind: 'directory' }],
        })
      })
      if (!early) await act(async () => reply.resolve())
      const target = document.activeElement
      expect(target?.getAttribute('data-path') ?? target?.getAttribute('role')).toBe(
        by === 'list' ? listed : moved,
      )
    },
  )
})

describe('focus after a rename through the adapter', () => {
  function adapterRename() {
    const outcome = Promise.withResolvers<TreeEditResult>()
    const move = vi.fn(() => outcome.promise)
    const model = new FileTreeModel()
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'name-field',
      move,
      indexed: {
        snapshot: createSubscribable({
          revision: 1,
          entries: ['a.txt', 'c.txt'].map((path) => ({ path, kind: 'file' as const })),
          loadedDirectoryPaths: new Set(['']),
        }),
        subscribePatches: () => () => {},
        requestResync: async () => {},
      },
    })
    return { model, adapter, move, outcome }
  }

  it.each(
    actions
      .filter((action) => action !== 'returns to the row')
      .flatMap((action) => [
        { action, status: 'completed' as const },
        { action, status: 'failed' as const },
      ]),
  )('$status, user $action', async ({ action, status }) => {
    const { model, adapter, move, outcome } = adapterRename()
    const host = show(<FileTreeView model={model} adapter={adapter} />)
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    expectFocus(host, row('b.txt'))
    meanwhile[action].act(host)
    await act(async () => {
      if (status === 'completed') {
        publications.snapshot(model)
        outcome.resolve({ status })
        return
      }
      outcome.resolve({ status, count: 0, error: new Error('exists') })
    })
    expectFocus(host, meanwhile[action][status === 'completed' ? 'renamed' : 'refused'])
    expect(move).toHaveBeenCalledTimes(1)
    if (action === 'types another name') expectUnfinishedName(host, model)
  })
})

describe('focus after a name field closes', () => {
  function openField(
    focused: string | undefined,
    opening: keyof typeof openings,
    path: string,
    props: Omit<FileTreeViewProps, 'ref'>,
  ) {
    const ref = createRef<FileTreeViewHandle>()
    const model = new FileTreeModel({ paths: ['src/a.txt', 'z.txt'] })
    const host = show(<FileTreeView model={model} ref={ref} {...props} />)
    if (focused !== undefined) focus(host, row(focused))
    act(() => openings[opening](ref.current!, path))
    return { model, host }
  }

  it.each([
    ['a new file', 'src'],
    ['a new folder', 'src'],
    ['a new file', ''],
    ['a rename', 'src'],
  ] as const)('Escape from %s in "%s" returns to the focused row', (opening, path) => {
    const { model, host } = openField('src', opening, path, {})
    press(type(host, 'name'), 'Escape')
    expectFocus(host, row('src'))
    press(document.activeElement!, 'ArrowDown')
    expect(model.getSnapshot().focusedPath).not.toBe('src')
  })

  it('Escape with no focused row leaves the keyboard in the tree', () => {
    const { host } = openField(undefined, 'a new file', '', {})
    press(type(host, 'name'), 'Escape')
    expectFocus(host, TREE)
    press(document.activeElement!, 'ArrowDown')
    expectFocus(host, row('src'))
  })

  it.each(['Enter with the same name', 'Enter for a delegated new file'])('%s', (title) => {
    const renaming = title === 'Enter with the same name'
    const submit = vi.fn(async () => {})
    const { host } = openField('src', renaming ? 'a rename' : 'a new file', 'src', {
      onRename: submit,
      onCreate: submit,
    })
    press(type(host, 'src'), 'Enter')
    expect(submit).toHaveBeenCalledTimes(renaming ? 0 : 1)
    expectFocus(host, row('src'))
  })

  it.each([true, false])('a new file through the adapter (accepted: %s)', async (accepted) => {
    const reply = Promise.withResolvers<void>()
    const listed = (revision: number, files: readonly string[]) => ({
      revision,
      entries: files.map((path) => ({ path, kind: 'file' as const })),
      loadedDirectoryPaths: new Set(['', 'src']),
    })
    const snapshot = createSubscribable<IndexedTreeSnapshot | undefined>(listed(1, ['src/a.txt']))
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'name-field-create',
      createFile: () => reply.promise,
      indexed: {
        snapshot,
        subscribePatches: () => () => {},
        requestResync: async () => {},
      },
    })
    const { host } = openField('src', 'a new file', 'src', { adapter, onError: vi.fn() })
    press(type(host, 'name'), 'Enter')
    expectFocus(host, row('src/name'))
    await act(async () => {
      if (!accepted) return reply.reject(new Error('exists'))
      snapshot.set(listed(2, ['src/a.txt', 'src/name']))
      reply.resolve()
    })
    expectFocus(host, accepted ? row('src/name') : TREE)
  })

  it.each([
    ['a rename', 'src', 0],
    ['a rename', 'lib', 1],
    ['a new file', '', 0],
    ['a new file', 'b.txt', 1],
  ] as const)('leaving %s for an editor with "%s"', async (opening, name, submitted) => {
    const submit = vi.fn(async () => {})
    const { host } = openField('src', opening, 'src', { onRename: submit, onCreate: submit })
    type(host, name)
    await act(async () => find(host, EDITOR).focus())
    expect(host.querySelector(FIELD)).toBeNull()
    expect(submit).toHaveBeenCalledTimes(submitted)
    expectFocus(host, EDITOR)
  })
})

describe('focus when a slow listing opens a name field', () => {
  it.each([
    ['rename', EDITOR, EDITOR],
    ['rename', FILTER, FILTER],
    ['rename', undefined, FIELD],
    ['create', EDITOR, EDITOR],
    ['create', undefined, FIELD],
  ] as const)('%s after moving to %s', async (kind, moved, expected) => {
    const listing = Promise.withResolvers<void>()
    const src = createSubscribable<DirectoryLoadState>({ status: 'idle' })
    const root = createSubscribable<DirectoryLoadState>({
      status: 'loaded',
      entries: [{ name: 'src', kind: 'directory' }],
    })
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'name-field-lazy',
      listFiles: async () => ['src/a.txt'],
      lazy: {
        getDirectoryState: (dir) => (dir ? src : root),
        async loadDirectory() {
          await listing.promise
          src.set({ status: 'loaded', entries: [{ name: 'a.txt', kind: 'file' }] })
        },
        subscribeInvalidation: () => () => {},
      },
    })
    const ref = createRef<FileTreeViewHandle>()
    const model = new FileTreeModel()
    const host = show(<FileTreeView model={model} adapter={adapter} ref={ref} />)
    await act(async () => model.setFilter('a.txt'))
    await act(async () => {
      if (kind === 'rename') ref.current!.startRename('src/a.txt')
      else ref.current!.startCreate('src', 'file')
    })
    expect(host.querySelector(FIELD)).toBeNull()
    if (moved) focus(host, moved)
    await act(async () => listing.resolve())
    expectFocus(host, expected)
    expect(model.getSnapshot().draft === undefined).toBe(moved !== undefined)
  })
})
