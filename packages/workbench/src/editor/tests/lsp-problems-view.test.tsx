import { act, StrictMode } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createSubscribable } from '../../core'
import { cleanupMounted, mount, rerender, unmountMounted } from '../../tests/mount'
import type { ProjectDiagnostics } from '../lsp/diagnostics'
import { Problems, type ProblemsProps } from '../lsp/problems'

const labels: ProblemsProps['labels'] = {
  group: 'Project diagnostics',
  pending: 'Checking…',
  progress: (done, total) => done + '/' + total,
  summary: (result, incomplete) =>
    [result.items.length, result.files, result.skipped, incomplete].join(' · '),
  code: (code) => 'E' + code,
}

function result(count: number): ProjectDiagnostics {
  const items = Array.from({ length: count }, (_, i) => ({
    path: 'file.js',
    line: i + 1,
    column: 2,
    message: '<b>message</b>',
    warning: false,
    code: i,
  }))
  return { items, files: 1, skipped: 2 }
}

function fixture() {
  const files = { changed: createSubscribable(0), incomplete: false, reconciling: false }
  const check = vi.fn<ProblemsProps['project']['check']>()
  const onOpen = vi.fn()
  const onFocusEditor = vi.fn()
  const props: ProblemsProps = {
    project: { files, check },
    labels,
    onOpen,
    onFocusEditor,
    renderIcon: () => <i aria-hidden='true' />,
    className: 'panel',
    statusClassName: 'count',
    itemClassName: 'row',
  }
  return { props, files, check, onOpen, onFocusEditor }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(180)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(26)
})

afterEach(() => {
  cleanupMounted()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function runScheduled() {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync()
  })
}

function press(key: string) {
  act(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

test('virtualized rows support keyboard jumps, opening, Escape and focus recovery', async () => {
  const { props, check, onOpen, onFocusEditor } = fixture()
  const diagnostics = result(121)
  check.mockResolvedValue(diagnostics)
  const host = mount(
    <StrictMode>
      <Problems {...props} />
    </StrictMode>,
  )
  await runScheduled()
  expect(check).toHaveBeenCalledTimes(1)
  const group = host.querySelector('[role="group"]')!
  expect(group.getAttribute('aria-label')).toBe(labels.group)
  expect(group.querySelectorAll('button').length).toBeLessThan(diagnostics.items.length)
  expect(group.querySelector('b')).toBeNull()
  const first = group.querySelector('button')!
  expect(first.textContent).toContain('<b>message</b>E0 · file.js:1:2')
  expect(first.querySelector('i')).not.toBeNull()
  act(() => first.focus())
  press('End')
  await Promise.resolve()
  const last = group.querySelector<HTMLButtonElement>('button[tabindex="0"]')!
  expect(last.textContent).toContain('file.js:121:2')
  expect(document.activeElement).toBe(last)
  press('ArrowDown')
  expect(document.activeElement).toBe(last)
  act(() => last.click())
  expect(onOpen).toHaveBeenCalledWith(diagnostics.items.at(-1))
  expect(onFocusEditor).not.toHaveBeenCalled()
  press('Escape')
  expect(onFocusEditor).toHaveBeenCalledTimes(1)
  const nextFocus = vi.fn()
  act(() =>
    rerender(
      <StrictMode>
        <Problems {...props} onFocusEditor={nextFocus} />
      </StrictMode>,
    ),
  )
  expect(onFocusEditor).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(last)
  await act(async () => unmountMounted())
  expect(nextFocus).toHaveBeenCalledTimes(1)
})

test('reconciling cancels a scan and ignores its late progress and results', async () => {
  const { props, files, check } = fixture()
  const pending = Promise.withResolvers<ProjectDiagnostics>()
  check.mockReturnValueOnce(pending.promise).mockResolvedValue(result(1))
  const host = mount(<Problems {...props} />)
  const status = host.querySelector('.panel .count[role="status"]')!
  await runScheduled()
  const [signal, progress] = check.mock.calls[0]!
  act(() => progress(12, 30))
  expect(status.textContent).toBe('12/30')
  files.reconciling = true
  act(() => files.changed.set(1))
  expect(signal.aborted).toBe(true)
  act(() => progress(24, 30))
  pending.resolve(result(3))
  await runScheduled()
  expect(check).toHaveBeenCalledTimes(1)
  expect(status.textContent).toBe(labels.pending)
  expect(host.querySelector('button')).toBeNull()
  files.reconciling = false
  files.incomplete = true
  act(() => {
    files.changed.set(2)
    files.changed.set(3)
  })
  await runScheduled()
  expect(check).toHaveBeenCalledTimes(2)
  expect(status.textContent).toBe('1 · 1 · 2 · true')
  expect(host.querySelectorAll('button.row')).toHaveLength(1)
})

test('edits retain focused rows until a check fails or the project changes', async () => {
  const { props, files, check, onFocusEditor } = fixture()
  check.mockResolvedValueOnce(result(1)).mockRejectedValueOnce(new Error('Check failed'))
  const host = mount(<Problems {...props} />)
  await runScheduled()
  const row = host.querySelector('button')!
  act(() => row.focus())
  act(() => files.changed.set(1))
  expect(document.activeElement).toBe(row)
  await runScheduled()
  expect(onFocusEditor).toHaveBeenCalledTimes(1)
  expect(host.querySelector('button')).toBeNull()
  expect(host.textContent).toBe('Check failed')
  const next = fixture()
  next.check.mockResolvedValue(result(0))
  act(() => rerender(<Problems {...next.props} />))
  expect(host.textContent).toBe(labels.pending)
  act(() => files.changed.set(2))
  await runScheduled()
  expect(check).toHaveBeenCalledTimes(2)
  expect(host.textContent).toBe('0 · 1 · 2 · false')
})
