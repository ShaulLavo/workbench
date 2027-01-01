import { act, createRef, StrictMode, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryLoadState } from '../../core/index'
import { createSubscribable } from '../../core/subscribable'
import { cleanupMounted, mount } from '../../tests/mount'
import { FileTreeModel } from '../index'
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
const show = (tree: ReactNode) => mount(<StrictMode>{tree}</StrictMode>)

/** Inside a shadow root, the document reports only the host as focused. */
function InShadowRoot({ children }: { readonly children: ReactNode }) {
  const [root, setRoot] = useState<ShadowRoot | null>(null)
  function attach(host: HTMLDivElement | null): void {
    if (host) setRoot(host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
  }
  return (
    <div data-shadow='' ref={attach}>
      {root ? createPortal(children, root) : null}
    </div>
  )
}

describe('focus when a slow listing opens a name field', () => {
  const PAGE = 'body'

  function slowListing(listed: string) {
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
          src.set({ status: 'loaded', entries: [{ name: listed, kind: 'file' }] })
        },
        subscribeInvalidation: () => () => {},
      },
    })
    return { adapter, finish: () => act(async () => listing.resolve()) }
  }

  const moves = [EDITOR, FILTER, PAGE, undefined]
  it.each(
    (['rename', 'create'] as const).flatMap((kind) =>
      moves.flatMap((moved) => [
        { kind, moved, shadow: false },
        { kind, moved, shadow: true },
      ]),
    ),
  )('$kind after moving to $moved (shadow root: $shadow)', async ({ kind, moved, shadow }) => {
    const { adapter, finish } = slowListing('a.txt')
    const ref = createRef<FileTreeViewHandle>()
    const model = new FileTreeModel()
    const tree = (
      <>
        <FileTreeView model={model} adapter={adapter} ref={ref} />
        <textarea data-testid='editor' />
      </>
    )
    const mounted = show(shadow ? <InShadowRoot>{tree}</InShadowRoot> : tree)
    const root = shadow ? mounted.querySelector('[data-shadow]')!.shadowRoot! : mounted
    const element = (selector: string) => root.querySelector<HTMLElement>(selector)!
    await act(async () => model.setFilter('a.txt'))
    act(() => element(row('src/a.txt')).focus())
    await act(async () => {
      if (kind === 'rename') ref.current!.startRename('src/a.txt')
      else ref.current!.startCreate('src', 'file')
    })
    expect(element(FIELD)).toBeNull()
    if (moved === PAGE) act(() => element(row('src/a.txt')).blur())
    if (moved && moved !== PAGE) act(() => element(moved).focus())
    await finish()
    expect(model.getSnapshot().draft === undefined).toBe(moved !== undefined)
    const scope = shadow ? (root as ShadowRoot) : document
    const expected = moved === PAGE ? document.body : element(moved ?? FIELD)
    expect((scope.activeElement ?? document.activeElement) === expected).toBe(true)
  })

  it('opens a new file after the listing removes the focused row', async () => {
    const { adapter, finish } = slowListing('other.txt')
    const ref = createRef<FileTreeViewHandle>()
    const model = new FileTreeModel()
    const host = show(<FileTreeView model={model} adapter={adapter} ref={ref} />)
    await act(async () => model.setFilter('a.txt'))
    act(() => host.querySelector<HTMLElement>(row('src/a.txt'))!.focus())
    await act(async () => ref.current!.startCreate('src', 'file'))
    await finish()
    expect(host.querySelector(row('src/a.txt'))).toBeNull()
    expect(document.activeElement === host.querySelector(FIELD)).toBe(true)
  })
})
