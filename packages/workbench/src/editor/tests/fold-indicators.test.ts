import type { EditorPluginContext } from '@singapore-editor/dom'
import { expect, it, vi } from 'vitest'
import { createWorkbenchEditorPlugins } from '../utils/plugins'

const custom = { kind: 'svg', viewBox: '0 0 12 12', path: 'M1 1L11 6L1 11Z' } as const

it.each(['expanded', 'collapsed'] as const)(
  'preserves a custom %s indicator and the other default',
  (state) => {
    const foldIcons = state === 'expanded' ? { expandedIcon: custom } : { collapsedIcon: custom }
    const plugin = createWorkbenchEditorPlugins({ foldIcons }).find(
      (item) => item.name === 'fold-gutter',
    )!
    const registerGutterContribution = vi.fn<EditorPluginContext['registerGutterContribution']>(
      () => ({ dispose: vi.fn() }),
    )
    const handle = plugin.activate({ registerGutterContribution } as unknown as EditorPluginContext)
    const contribution = registerGutterContribution.mock.calls[0]![0]
    const cell = contribution.createCell(document)
    const renderer = contribution.snapshotRenderer!
    try {
      expect(renderer.restore(cell, state)).toBe(true)
      expect(cell.querySelector('path')?.getAttribute('d')).toBe(custom.path)
      const button = cell.querySelector('button')!
      expect(button.classList.contains(`wb-fold-default-${state}`)).toBe(false)
      const other = state === 'expanded' ? 'collapsed' : 'expanded'
      expect(renderer.restore(cell, other)).toBe(true)
      expect(button.classList.contains(`wb-fold-default-${other}`)).toBe(true)
      expect(cell.querySelector('path')).not.toBeNull()
      expect(cell.querySelector('path')?.getAttribute('d')).not.toBe(custom.path)
    } finally {
      contribution.disposeCell?.(cell)
      if (handle && 'dispose' in handle) handle.dispose()
    }
  },
)
