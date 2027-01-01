import { act, createRef, StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanupMounted, mount } from '../../tests/mount'
import { FileTreeModel, prepareFileTreeInput } from '../model'
import { FileTreeView, type FileTreeViewHandle } from '../react'

afterEach(() => {
  cleanupMounted()
  vi.restoreAllMocks()
})

const file = 'src/old.ts'
const typed = 'unfinished.ts'
const edits = [
  { kind: 'move', moves: [{ from: 'src', to: 'lib', entryKind: 'directory' }] },
] as const

function tree() {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(280)
  const model = new FileTreeModel({ paths: [file, 'other.ts'], initialExpanded: ['src'] })
  const ref = createRef<FileTreeViewHandle>()
  const onRename = vi.fn()
  const onCreate = vi.fn()
  const host = mount(
    <StrictMode>
      <textarea />
      <FileTreeView {...{ model, ref, onRename, onCreate }} />
    </StrictMode>,
  )
  const editor = host.querySelector('textarea')!
  const field = () => host.querySelector<HTMLInputElement>('[data-testid="wb-tree-inline-input"]')
  return { model, view: ref.current!, editor, field, onRename, onCreate }
}

function typeName(input: HTMLInputElement, name: string) {
  expect(document.activeElement).toBe(input)
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(input.value).toBe(name)
}

function hide(model: FileTreeModel, cause: string) {
  if (cause === 'filter') {
    model.setFilter('other')
    return () => model.setFilter('')
  }
  if (cause === 'collapseAll') {
    model.collapseAll()
    return () => model.setExpanded('src', true)
  }
  if (cause === 'listing') {
    model.index.setLazyDirectoryState('', { status: 'loading' })
    model.notifyIndexChange()
    return () => {
      model.index.setLazyDirectoryState('', {
        status: 'loaded',
        entries: [
          { name: 'src', kind: 'directory' },
          { name: 'added.ts', kind: 'file' },
        ],
      })
      model.notifyIndexChange()
    }
  }
  const id = model.beginOptimistic(edits)
  return () => {
    model.finishOptimistic(id, edits, false)
  }
}

for (const name of ['Rename', 'New file', 'New folder']) {
  it.each(['filter', 'collapseAll', 'listing', 'move'])(
    `keeps ${name} text and leaves the editor focused after %s`,
    async (cause) => {
      const { model, view, field, editor, onCreate, onRename } = tree()
      const kind = name === 'New folder' ? 'directory' : 'file'
      if (name === 'Rename') act(() => view.startRename(file))
      else act(() => view.startCreate('src', kind))
      typeName(field()!, typed)
      let show!: () => void
      act(() => {
        show = hide(model, cause)
      })
      expect(field()).toBeNull()
      editor.focus()
      act(show)
      const returned = field()!
      expect.soft(returned.value).toBe(typed)
      expect.soft(document.activeElement === editor).toBe(true)
      expect(onRename).not.toHaveBeenCalled()
      expect(onCreate).not.toHaveBeenCalled()
      returned.focus()
      await act(async () => {
        returned.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      const dir = cause === 'move' ? 'lib' : 'src'
      if (name === 'Rename')
        expect(onRename).toHaveBeenCalledExactlyOnceWith(dir + '/old.ts', dir + '/' + typed)
      else expect(onCreate).toHaveBeenCalledExactlyOnceWith(dir, kind, typed)
    },
  )
}

it('resumes the interrupted selection only while focus stayed on the body', () => {
  const { view, model, field, editor } = tree()
  act(() => view.startRename(file))
  expect([field()!.selectionStart, field()!.selectionEnd]).toEqual([0, 3])
  typeName(field()!, typed)
  field()!.setSelectionRange(2, 5, 'backward')
  act(() => model.collapseAll())
  expect(document.activeElement).toBe(document.body)
  act(() => model.setExpanded('src', true))
  expect(document.activeElement).toBe(field())
  expect([field()!.selectionStart, field()!.selectionEnd]).toEqual([2, 5])
  expect(field()!.selectionDirection).toBe('backward')
  act(() => model.collapseAll())
  editor.focus()
  editor.blur()
  act(() => model.setExpanded('src', true))
  expect(document.activeElement).toBe(document.body)
  field()!.focus()
  expect([field()!.selectionStart, field()!.selectionEnd]).toEqual([typed.length, typed.length])
})

it('publishes edits without rebuilding rows and accepts a replacement at the same path', () => {
  const { model, field, editor } = tree()
  const draft = { mode: 'rename', path: file, text: 'host.ts' } as const
  act(() => model.setDraft(draft))
  const opened = model.getSnapshot()
  expect(field()!.value).toBe(draft.text)
  typeName(field()!, typed)
  expect(opened.draft?.text).toBe(draft.text)
  expect(model.getSnapshot().draft?.text).toBe(typed)
  expect(model.getSnapshot().projection).toBe(opened.projection)
  act(() => model.setDraftText('in/place'))
  expect(field()!.value).toBe('in/place')
  act(() => model.setFilter('other'))
  editor.focus()
  act(() => model.setFilter(''))
  expect(field()!.getAttribute('aria-invalid')).toBe('true')
  act(() => model.setDraft(draft))
  expect(field()!.value).toBe(draft.text)
  expect(document.activeElement).toBe(field())
})

it('keeps a hidden draft through keyboard navigation and replaces it on F2', () => {
  const { model, view, field } = tree()
  act(() => view.startCreate('src', 'directory'))
  typeName(field()!, typed)
  act(() => model.collapseAll())
  act(() => {
    view.focusPath('src')
  })
  const press = (key: string) => {
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    })
  }
  press('ArrowDown')
  expect(model.getSnapshot().draft?.text).toBe(typed)
  press('F2')
  expect(field()!.value).toBe('other.ts')
  expect(document.activeElement).toBe(field())
  press('Escape')
  act(() => model.setExpanded('src', true))
  expect(field()).toBeNull()
})

it.each(['rename', 'create'])('discards a hidden %s when its target disappears', (mode) => {
  const { model, view, field } = tree()
  if (mode === 'rename') act(() => view.startRename(file))
  else act(() => view.startCreate('src', 'file'))
  typeName(field()!, typed)
  act(() => model.collapseAll())
  act(() => model.replacePreparedInput(prepareFileTreeInput(['other.ts'])))
  expect(model.getSnapshot().draft).toBeUndefined()
  act(() => {
    model.replacePreparedInput(prepareFileTreeInput([file]))
    model.setExpanded('src', true)
  })
  expect(field()).toBeNull()
})

it('validates the kept text against the latest siblings', () => {
  const { view, model, field } = tree()
  act(() => view.startCreate('src', 'file'))
  typeName(field()!, typed)
  expect(field()!.getAttribute('aria-invalid')).toBe('false')
  act(() => model.replacePreparedInput(prepareFileTreeInput([file, 'src/' + typed])))
  expect(field()!.getAttribute('aria-invalid')).toBe('true')
  act(() => model.replacePreparedInput(prepareFileTreeInput([file])))
  expect(field()!.getAttribute('aria-invalid')).toBe('false')
  expect(field()!.value).toBe(typed)
})
