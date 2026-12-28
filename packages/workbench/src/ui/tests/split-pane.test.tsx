import { act, StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanupMounted, mountBare, rerenderBare } from '../../tests/mount'
import { createSplitPane, SplitPane } from '../index'
import { PanelGroup } from '../components/split-panels'

afterEach(cleanupMounted)

function press(handle: Element, key: string) {
  handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

it('keeps the first panel mounted across changes of axis and single-pane mode', () => {
  const content = <input defaultValue='draft' />
  const host = mountBare(
    <StrictMode>
      <SplitPane first={content} second='Preview' label='Resize' />
    </StrictMode>,
  )
  const input = host.querySelector('input')!
  const handle = host.querySelector('[role=separator]')!
  expect(handle.getAttribute('aria-controls')).toBe(input.parentElement?.id)
  expect(handle.getAttribute('aria-orientation')).toBe('vertical')
  press(handle, 'End')
  act(() =>
    rerenderBare(
      <StrictMode>
        <SplitPane label='Resize' axis='vertical' first={content} second='Preview' />
      </StrictMode>,
    ),
  )
  expect(handle.getAttribute('aria-orientation')).toBe('horizontal')
  expect(handle.getAttribute('aria-valuenow')).toBe('85')
  act(() =>
    rerenderBare(
      <StrictMode>
        <SplitPane label='Resize' first={content} />
      </StrictMode>,
    ),
  )
  expect(host.querySelector('input')).toBe(input)
  expect(host.querySelector('[role=separator]')).toBeNull()
  act(() =>
    rerenderBare(
      <StrictMode>
        <SplitPane label='Resize' first={content} second='Preview' />
      </StrictMode>,
    ),
  )
  expect(host.querySelector('[role=separator]')?.getAttribute('aria-valuenow')).toBe('85')
})

it('changes only adjacent weights, keeps a local split through edits, and accepts host updates', () => {
  const onResize = vi.fn()
  function group(text: string, size: number) {
    return (
      <PanelGroup
        axis='horizontal'
        label='Resize'
        onResize={onResize}
        panels={[
          { id: 'a', size: 20, content: text },
          { id: 'b', size, content: 'b' },
          { id: 'c', size: 50, content: 'c' },
        ]}
      />
    )
  }
  const host = mountBare(group('a', 30))
  const [first, second] = host.querySelectorAll('[role=separator]')
  press(first!, 'Enter')
  expect(onResize).toHaveBeenCalledWith([
    { id: 'a', size: 25 },
    { id: 'b', size: 25 },
    { id: 'c', size: 50 },
  ])
  act(() => rerenderBare(group('edited', 30)))
  expect(first!.getAttribute('aria-valuenow')).toBe('50')
  expect(second!.getAttribute('aria-valuenow')).toBe('33')
  act(() => rerenderBare(group('edited', 20)))
  expect(second!.getAttribute('aria-valuenow')).toBe('29')
})

it('resizes a stacked DOM pair and rolls back a cancelled drag', async () => {
  const first = document.createElement('div')
  const second = document.createElement('div')
  const root = createSplitPane({ first, second, label: 'Resize peers', axis: 'vertical' })
  const handle = root.querySelector<HTMLElement>('[role=separator]')!
  for (const pane of [first, second]) {
    vi.spyOn(pane.parentElement!, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    )
  }
  const pointer = (type: string, clientY: number) =>
    handle.dispatchEvent(new PointerEvent(type, { clientY, pointerId: 1 }))
  press(handle, 'ArrowDown')
  expect(handle.getAttribute('aria-valuenow')).toBe('62')
  pointer('pointerdown', 100)
  pointer('pointermove', 120)
  await new Promise(requestAnimationFrame)
  expect(handle.getAttribute('aria-valuenow')).toBe('72')
  pointer('pointercancel', 120)
  expect(handle.getAttribute('aria-valuenow')).toBe('62')
  press(handle, 'End')
  expect(handle.getAttribute('aria-valuenow')).toBe('85')
  root.setAxis('horizontal')
  expect(handle.getAttribute('aria-valuenow')).toBe('85')
  handle.dispatchEvent(new MouseEvent('dblclick'))
  expect(handle.getAttribute('aria-valuenow')).toBe('50')
})
