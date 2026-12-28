import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { type EditorDocumentAdapter, createSubscribable } from '../../core'
import { cleanupMounted, mount, rerender } from '../../tests/mount'
import { CodeEditor } from '../code-editor'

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
