import { act } from 'react'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { type EditorDocumentAdapter, createSubscribable } from '../../core'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { CodeEditor, lockDocumentPaths } from '../index'

afterEach(cleanupMounted)

test('only an unhandled standalone Save gesture dispatches, and hosts can own it', async () => {
  const saveDocument = vi.fn<EditorDocumentAdapter['saveDocument']>(async () => ({
    written: true,
    nextRevision: '2',
  }))
  const conflict = createSubscribable(undefined)
  const adapter: EditorDocumentAdapter = {
    loadDocument: async () => ({ text: 'hello', revision: '1', byteLength: 5 }),
    getConflict: () => conflict,
    saveDocument,
  }
  const props = { adapter, documentId: 'main.ts', highlighting: false } as const
  const host = mount(<CodeEditor {...props} />)
  await act(async () => {})
  const root = host.querySelector('[data-wb-editor]')!
  expect(root.getAttribute('data-status')).toBe('ready')
  async function press(options: KeyboardEventInit, handled = false) {
    const event = new KeyboardEvent('keydown', {
      key: 's',
      bubbles: true,
      cancelable: true,
      ...options,
    })
    if (handled) event.preventDefault()
    await act(async () => {
      root.dispatchEvent(event)
    })
    return event.defaultPrevented
  }
  expect(await press({ ctrlKey: true, shiftKey: true })).toBe(false)
  expect(await press({ metaKey: true, altKey: true })).toBe(false)
  expect(await press({ ctrlKey: true, metaKey: true })).toBe(false)
  expect(await press({ ctrlKey: true, isComposing: true })).toBe(false)
  await press({ ctrlKey: true }, true)
  expect(saveDocument).not.toHaveBeenCalled()
  expect(await press({ ctrlKey: true })).toBe(true)
  expect(await press({ metaKey: true })).toBe(true)
  expect(saveDocument).toHaveBeenCalledTimes(2)
  act(() => rerender(<CodeEditor {...props} bindSaveShortcut={false} />))
  expect(await press({ ctrlKey: true })).toBe(false)
  expect(await press({ metaKey: true })).toBe(false)
  expect(saveDocument).toHaveBeenCalledTimes(2)
})

test.each([
  { action: 'Save', refused: false },
  { action: 'Save', refused: true },
  { action: 'Keep mine', refused: false },
  { action: 'Keep mine', refused: true },
])(
  'queued $action reports the moved write target (refused=$refused)',
  async ({ action, refused }) => {
    const keepMine = action === 'Keep mine'
    const conflict = createSubscribable(undefined)
    const refusal = { written: false, currentText: 'newer', currentRevision: '3' } as const
    const events: unknown[] = []
    const adapter: EditorDocumentAdapter = {
      getConflict: () => conflict,
      loadDocument: async () => ({
        text: 'disk',
        revision: '2',
        byteLength: 4,
        recoveredDraft: {
          text: 'mine',
          baseRevision: keepMine ? '1' : '2',
          conflictWithDisk: keepMine,
        },
      }),
      saveDocument: async (id, text, expected) => {
        events.push(['write', id, text, expected])
        return refused ? refusal : { written: true, nextRevision: '3' }
      },
      onDurableSave: (id) => events.push(['durable', id]),
    }
    const editor = (documentId: string) => (
      <CodeEditor
        adapter={adapter}
        documentId={documentId}
        highlighting={false}
        onSave={(id) => events.push(['save', id])}
        onWriteConflict={(id, outcome) => events.push(['conflict', id, outcome])}
      />
    )
    const host = mount(editor('a.txt'))
    await act(async () => {})
    const lock = await lockDocumentPaths(adapter, ['a.txt', 'b.txt'])
    onTestFinished(lock.release)
    await act(async () => {
      if (keepMine)
        return host
          .querySelector<HTMLButtonElement>('[data-testid="wb-editor-conflict-keep"]')!
          .click()
      const save = new KeyboardEvent('keydown', {
        key: 's',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      host.querySelector('[data-wb-editor]')!.dispatchEvent(save)
      expect(save.defaultPrevented).toBe(true)
    })
    act(() => {
      lock.commitRename('a.txt', 'b.txt')
      rerender(editor('b.txt'))
    })
    expect(events).toEqual([])
    await act(async () => lock.release())
    const write = ['write', 'b.txt', 'mine', '2']
    if (refused) {
      expect(events).toEqual([write, ['conflict', 'b.txt', refusal]])
      return
    }
    expect(events).toEqual([write, ['durable', 'b.txt'], ['save', 'b.txt']])
  },
)
