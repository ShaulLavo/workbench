import { act, createRef, StrictMode, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IndexedTreePatch, OptimisticTreeMutation, TreeEditResult } from '../../core/index'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { FileTreeModel, prepareFileTreeInput } from '../index'
import { FileTreeView, type FileTreeViewHandle } from '../react'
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
  expect(model.getSnapshot().draft).toEqual({ mode: 'rename', path: 'c.txt', text: 'partial' })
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

  it.each(['publish first', 'reply first', 'refuse', 'throw'])(
    'restores the row in a focusable shadow host (%s)',
    async (order) => {
      const host = mount(<></>)
      host.tabIndex = -1
      const root = host.attachShadow({ mode: 'open' })
      const tree = root.appendChild(document.createElement('div'))
      const model = new FileTreeModel({ paths: ['a.txt', 'c.txt'] })
      const reply = Promise.withResolvers<void>()
      const onRename = () => {
        if (order === 'throw') throw new Error('exists')
        return reply.promise
      }
      const view = <FileTreeView model={model} onRename={onRename} />
      act(() => rerender(<StrictMode>{createPortal(view, tree)}</StrictMode>))
      focus(tree, row('a.txt'))
      press(find(tree, row('a.txt')), 'F2')
      const field = find(tree, FIELD) as HTMLInputElement
      expect(root.activeElement).toBe(field)
      enterName(field, 'b.txt')
      press(field, 'Enter')
      if (order === 'publish first') act(() => publications['prepared list'](model))
      if (order === 'refuse') await act(async () => reply.reject(new Error('exists')))
      if (order !== 'throw' && order !== 'refuse') await act(async () => reply.resolve())
      if (order === 'reply first') act(() => publications['prepared list'](model))
      const path = order === 'refuse' || order === 'throw' ? 'a.txt' : 'b.txt'
      expect(root.activeElement).toBe(find(tree, row(path)))
      press(root.activeElement!, 'F2')
      expect(find(tree, FIELD).getAttribute('aria-label')).toBe(`Rename ${path}`)
    },
  )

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
})

describe('focus after renaming a folder', () => {
  const cases = [
    // A replaced list closes the folders, so only the renamed one has a row.
    // [renamed folder, focused before, focused while waiting, row after a move, row after a list]
    ['a', undefined, undefined, 'n/b', 'n'],
    ['a', 'a/b/f.txt', undefined, 'n/b', 'n'],
    ['a', undefined, row('a/b'), 'n/b', 'n'],
    ['a/b', undefined, '[data-wb-drop-segment="a/b"]', 'a/n', 'a/n'],
    ['a', undefined, row('a/b/f.txt'), 'n/b', 'n'],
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
    const onRename = vi.fn((_from: string, to: string) => {
      if (to.startsWith('throws')) throw new Error('exists')
      const reply = Promise.withResolvers<void>()
      replies.push(reply)
      return reply.promise
    })
    const onError = vi.fn()
    const host = show(<FileTreeView model={model} onRename={onRename} onError={onError} />)
    press(rename(host, from, name), 'Enter')
    const accept = (index = 0) => act(async () => replies[index]!.resolve())
    const refuse = (index = 0) => act(async () => replies[index]!.reject(new Error('exists')))
    return { model, host, accept, refuse, onRename }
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

  it.each([
    { early: true, refocus: false },
    { early: false, refocus: false },
    { early: true, refocus: true },
    { early: false, refocus: true },
  ])(
    'follows a folder that leaves its compact row (reply first: $early, refocus: $refocus)',
    async ({ early, refocus }) => {
      const { model, host, accept } = startRename(['a/b/f.txt'], 'a/b', 'n', ['a', 'a/b'])
      if (refocus) focus(host, row('a/b'))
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

  it.each([true, false])('follows a name that a filter hides (reply first: %s)', async (early) => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    act(() => model.setFilter('c.txt'))
    if (early) await accept()
    list(model, 'b.txt', 'c.txt')
    if (!early) await accept()
    act(() => model.setFilter(''))
    expectCurrentRow(host, 'b.txt')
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

  it.each([
    ['empty first', [[], ['b.txt', 'c.txt']]],
    ['shown, emptied and shown again', [['b.txt'], [], ['b.txt', 'c.txt']]],
  ])('follows a list that refreshes in steps: %s', async (_title, steps) => {
    const { model, host, accept } = startRename(['a.txt', 'c.txt'], 'a.txt', 'b.txt')
    for (const paths of steps) list(model, ...paths)
    await accept()
    expectCurrentRow(host, 'b.txt')
  })

  it.each(['answered', 'unanswered'])(
    'renames the right file after its old name is used again (first rename %s)',
    async (first) => {
      const { model, host, accept, onRename } = startRename(['a.txt', 'x.txt'], 'a.txt', 'b.txt')
      list(model, 'b.txt', 'x.txt')
      if (first === 'answered') await accept(0)
      list(model, 'a.txt', 'b.txt', 'x.txt')
      press(rename(host, 'a.txt', 'd.txt'), 'Enter')
      list(model, 'b.txt', 'd.txt', 'x.txt')
      await accept(1)
      press(document.activeElement!, 'F2')
      press(type(host, 'e.txt'), 'Enter')
      expect(onRename).toHaveBeenLastCalledWith('d.txt', 'e.txt')
    },
  )

  it.each(['before', 'after'])(
    'follows the accepted name when another writer takes the refused one (accepted %s the list)',
    async (when) => {
      const { model, host, accept, refuse } = startRename(['a.txt', 'x.txt'], 'a.txt', 'b.txt')
      press(rename(host, 'a.txt', 'd.txt'), 'Enter')
      if (when === 'before') await accept(1)
      list(model, 'b.txt', 'd.txt', 'x.txt')
      await refuse(0)
      if (when === 'after') await accept(1)
      expectCurrentRow(host, 'd.txt')
    },
  )

  it.each(['a new file', 'another file', 'a list'])(
    'follows the rename when %s takes the old name at once',
    async (taken) => {
      const { model, host, accept } = startRename(['a.txt', 'x.txt'], 'a.txt', 'b.txt')
      if (taken === 'a list') list(model, 'a.txt', 'b.txt', 'x.txt')
      else act(() => void model.applyPatch(reuseOldName(taken === 'a new file')))
      await accept()
      expectCurrentRow(host, 'b.txt')
    },
  )

  it.each(['before', 'after'])(
    'focuses a folder that was renamed together with its file (accepted %s the list)',
    async (when) => {
      const { model, host, accept } = startRename(['a/f.txt', 'a/x.txt'], 'a', 'b', ['a'])
      press(rename(host, 'a/f.txt', 'g.txt'), 'Enter')
      if (when === 'before') await accept(0)
      act(() => {
        model.replacePreparedInput(prepareFileTreeInput(['b/g.txt', 'b/x.txt']))
        model.setExpanded('b', true)
      })
      if (when === 'after') await accept(0)
      expectCurrentRow(host, 'b')
    },
  )
})

/** `a.txt` becomes `b.txt`, and something else is called `a.txt` from then on. */
function reuseOldName(created: boolean): IndexedTreePatch {
  const move = (from: string, to: string): OptimisticTreeMutation => ({
    kind: 'move',
    moves: [{ from, to, entryKind: 'file' }],
  })
  const reused: OptimisticTreeMutation = created
    ? { kind: 'create', path: 'a.txt', entryKind: 'file' }
    : move('x.txt', 'a.txt')
  return {
    kind: 'batch',
    baseRevision: 0,
    nextRevision: 1,
    mutations: [move('a.txt', 'b.txt'), reused],
  }
}

describe('a rename that is answered before its new row exists', () => {
  async function waiting() {
    const { model, host } = hostRename(() => {})
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    await act(async () => {})
    return { model, host, publish: () => publications['prepared list'](model) }
  }

  it.each([FILTER, EDITOR, row('c.txt')])('is dropped once the user focuses %s', async (other) => {
    const { host, publish } = await waiting()
    focus(host, other)
    act(() => find(host, other).blur())
    act(() => publish())
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves a field alone that opens together with the row', async () => {
    const { model, host, publish } = await waiting()
    act(() => {
      publish()
      model.setDraft({ mode: 'rename', path: 'c.txt', text: 'c.txt' })
    })
    type(host, 'partial')
    expectUnfinishedName(host, model)
  })
})

it('follows each of two renames that are answered in order', async () => {
  const replies = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  let next = 0
  const { model, host } = hostRename(() => replies[next++]!.promise)
  press(rename(host, 'a.txt', 'b.txt'), 'Enter')
  press(rename(host, 'c.txt', 'd.txt'), 'Enter')
  act(() => model.replacePreparedInput(prepareFileTreeInput(['b.txt', 'd.txt'])))
  await act(async () => replies[0]!.resolve())
  expectFocus(host, row('b.txt'))
  await act(async () => replies[1]!.resolve())
  expectFocus(host, row('d.txt'))
})

it.each(['Escape', 'Enter'])('%s on an unchanged name keeps its row inside another list', (key) => {
  const model = new FileTreeModel({ paths: ['a.txt', 'x.txt'] })
  const host = show(
    <section data-index='1'>
      <FileTreeView model={model} />
    </section>,
  )
  press(rename(host, 'x.txt', 'x.txt'), key)
  expectFocus(host, row('x.txt'))
  expect(model.getSnapshot().focusedPath).toBe('x.txt')
})

it.each(['completed', 'failed'] as const)(
  'a rename through the adapter leaves a newer field alone when it %s',
  async (status) => {
    const outcome = Promise.withResolvers<TreeEditResult>()
    const model = new FileTreeModel()
    const view = createRef<FileTreeViewHandle>()
    const adapter = createTestFileSystemAdapter({
      workspaceId: 'name-field',
      move: () => outcome.promise,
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
    const host = show(<FileTreeView ref={view} model={model} adapter={adapter} />)
    press(rename(host, 'a.txt', 'b.txt'), 'Enter')
    act(() => view.current!.startRename('c.txt'))
    type(host, 'partial')
    await act(async () => {
      outcome.resolve(
        status === 'completed' ? { status } : { status, count: 0, error: new Error('exists') },
      )
    })
    expectUnfinishedName(host, model)
    expectFocus(host, FIELD)
  },
)
