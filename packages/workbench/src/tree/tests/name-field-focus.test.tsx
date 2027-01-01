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

function enterName(input: HTMLInputElement, name: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function type(host: HTMLElement, name: string): HTMLInputElement {
  const input = find(host, FIELD) as HTMLInputElement
  expect(document.activeElement).toBe(input)
  enterName(input, name)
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

/** Focus alone is not enough. F2 acts on the row the model knows about. */
function expectCurrentRow(host: HTMLElement, path: string): void {
  expectFocus(host, row(path))
  press(document.activeElement!, 'F2')
  expect(find(host, FIELD).getAttribute('aria-label')).toBe(`Rename ${path.split('/').at(-1)}`)
}

describe('the current row after a list replaces the renamed one', () => {
  const list = (model: FileTreeModel, ...paths: string[]) =>
    act(() => model.replacePreparedInput(prepareFileTreeInput(paths)))

  function startRename(
    paths: readonly string[],
    from: string,
    name: string,
    expanded: string[] = [],
  ) {
    const model = new FileTreeModel({ paths, initialExpanded: expanded })
    const replies: ReturnType<typeof Promise.withResolvers<void>>[] = []
    const onRename = (_from: string, to: string) => {
      if (to.startsWith('throws')) throw new Error('exists')
      const reply = Promise.withResolvers<void>()
      replies.push(reply)
      return reply.promise
    }
    const onError = vi.fn()
    const host = show(<FileTreeView model={model} onRename={onRename} onError={onError} />)
    press(rename(host, from, name), 'Enter')
    const accept = (index = 0) => act(async () => replies[index]!.resolve())
    const refuse = (index = 0) => act(async () => replies[index]!.reject(new Error('exists')))
    return { model, host, accept, refuse }
  }

  it.each([true, false])(
    'keeps the last folder of a compact row (reply first: %s)',
    async (early) => {
      const { model, host, accept } = startRename(['a/b/f.txt'], 'a/b', 'n', ['a', 'a/b'])
      if (early) await accept()
      list(model, 'a/n/f.txt')
      if (!early) await accept()
      expectCurrentRow(host, 'a/n')
    },
  )

  it.each([true, false])(
    'follows a folder that leaves its compact row (reply first: %s)',
    async (early) => {
      const { model, host, accept } = startRename(['a/b/f.txt'], 'a/b', 'n', ['a', 'a/b'])
      if (early) await accept()
      list(model, 'a/n/f.txt', 'a/other.txt')
      if (!early) await accept()
      expectCurrentRow(host, 'a/n')
    },
  )

  it.each(['throws', 'refused before the list', 'refused after the list'])(
    'keeps the first rename when a second one of the same file is %s',
    async (second) => {
      const { model, host, accept, refuse } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
      press(rename(host, 'a.txt', second === 'throws' ? 'throws.txt' : 'd.txt'), 'Enter')
      if (second === 'refused before the list') await refuse(1)
      list(model, 'b.txt', 'c.txt')
      if (second === 'refused after the list') await refuse(1)
      await accept()
      expectCurrentRow(host, 'b.txt')
    },
  )

  it.each(['before', 'after'])(
    'follows the second rename of a file when the first is refused %s the list',
    async (when) => {
      const { model, host, accept, refuse } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
      press(rename(host, 'a.txt', 'd.txt'), 'Enter')
      if (when === 'before') await refuse(0)
      list(model, 'c.txt', 'd.txt')
      if (when === 'after') await refuse(0)
      await accept(1)
      expectCurrentRow(host, 'd.txt')
    },
  )

  it.each(['first', 'second'])(
    'follows two renames in a row when the %s reply is last',
    async (last) => {
      const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
      list(model, 'b.txt', 'c.txt')
      if (last === 'second') await accept(0)
      press(rename(host, 'b.txt', 'd.txt'), 'Enter')
      list(model, 'c.txt', 'd.txt')
      await accept(1)
      if (last === 'first') await accept(0)
      expectCurrentRow(host, 'd.txt')
    },
  )

  it.each([0, 1])(
    'keeps the current row when both renames of a file are refused (%s first)',
    async (first) => {
      const { host, refuse } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
      press(rename(host, 'a.txt', 'd.txt'), 'Enter')
      await refuse(first)
      await refuse(1 - first)
      expectCurrentRow(host, 'a.txt')
    },
  )

  it.each([
    ['a', 'n/b', 'c.txt', 'n'],
    ['a/b', 'a/n', 'a/z.txt', 'a/n'],
  ])('follows %s to %s when the list arrives in two steps', async (from, to, first, expected) => {
    const model = new FileTreeModel({ paths: ['a/b/f.txt'], initialExpanded: ['a', 'a/b'] })
    const view = createRef<FileTreeViewHandle>()
    const host = show(<FileTreeView ref={view} model={model} onRename={() => {}} />)
    focus(host, row('a/b'))
    act(() => view.current!.startRename(from))
    press(type(host, 'n'), 'Enter')
    await act(async () => {})
    list(model, first)
    list(model, `${to}/f.txt`, 'c.txt')
    expectCurrentRow(host, expected)
  })

  it('keeps an open name field when its compact row changes', () => {
    const model = new FileTreeModel({ paths: ['a/b/f.txt'], initialExpanded: ['a', 'a/b'] })
    const view = createRef<FileTreeViewHandle>()
    const host = show(<FileTreeView ref={view} model={model} onRename={() => {}} />)
    act(() => view.current!.startRename('a'))
    type(host, 'partial')
    list(model, 'a/b/f.txt', 'a/other.txt')
    expectFocus(host, FIELD)
  })

  it('leaves the current row empty after the app clears it', async () => {
    const { model, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    list(model, 'b.txt', 'c.txt')
    await accept()
    act(() => model.setGitState(undefined))
    act(() => model.setFilter('b'))
    act(() => model.setFocusedPath(undefined))
    expect(model.getSnapshot().focusedPath).toBeUndefined()
  })

  it.each([true, false])('follows a name that a filter hides (reply first: %s)', async (early) => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    act(() => model.setFilter('c.txt'))
    if (early) await accept()
    list(model, 'b.txt', 'c.txt')
    if (!early) await accept()
    act(() => model.setFilter(''))
    expectCurrentRow(host, 'b.txt')
  })

  it.each([
    ['src stays open', ['src'], 'src/b.txt'],
    ['src is closed', [], 'src'],
  ])('follows a filtered name inside a folder when %s', async (_title, expanded, expected) => {
    const { model, host, accept } = startRename(['src/a.txt', 'src/c.txt'], 'src/a.txt', 'b.txt', [
      'src',
    ])
    act(() => model.setFilter('c.txt'))
    list(model, 'src/b.txt', 'src/c.txt')
    await accept()
    expectFocus(host, TREE)
    if (expanded.length === 0) act(() => model.collapseAll())
    act(() => model.setFilter(''))
    expectCurrentRow(host, expected)
  })

  it('leaves a filtered name alone once the user moved away', async () => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    act(() => model.setFilter('c.txt'))
    list(model, 'b.txt', 'c.txt')
    await accept()
    focus(host, EDITOR)
    act(() => model.setFilter(''))
    expectFocus(host, EDITOR)
  })

  it('moves to the folder when it closes before the new name arrives', async () => {
    const { model, host, accept } = startRename(['src/a.txt', 'z.txt'], 'src/a.txt', 'b.txt', [
      'src',
    ])
    act(() => model.setExpanded('src', false))
    expectFocus(host, row('src'))
    list(model, 'src/b.txt', 'z.txt')
    await accept()
    expectCurrentRow(host, 'src')
  })

  it.each([
    ['empty first', [[], ['b.txt', 'c.txt']]],
    ['shown, emptied and shown again', [['b.txt'], [], ['b.txt', 'c.txt']]],
  ])('follows a list that refreshes in steps: %s', async (_title, steps) => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    for (const paths of steps) list(model, ...paths)
    await accept()
    expectCurrentRow(host, 'b.txt')
  })

  it('follows a new name far outside the rendered rows', async () => {
    const files = Array.from(
      { length: 400 },
      (_, index) => `m${String(index).padStart(3, '0')}.txt`,
    )
    const { model, host, accept } = startRename(['a.txt'].concat(files), 'a.txt', 'z.txt')
    list(model, ...files, 'z.txt')
    await accept()
    expectCurrentRow(host, 'z.txt')
  })

  it('gives the tree its current row back while the user is in an editor', async () => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    focus(host, EDITOR)
    list(model, 'b.txt', 'c.txt')
    await accept()
    expectFocus(host, EDITOR)
    expect(model.getSnapshot().focusedPath).toBe('b.txt')
  })

  it('keeps a compact row that gains a sibling under the keyboard', () => {
    const model = new FileTreeModel({ paths: ['a/b/f.txt'], initialExpanded: ['a', 'a/b'] })
    const host = show(<FileTreeView model={model} />)
    focus(host, row('a/b'))
    list(model, 'a/b/f.txt', 'a/other.txt')
    expectCurrentRow(host, 'a/b')
  })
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
