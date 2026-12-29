import { createSubscribable } from '@shaulavo/workbench/core'
import type { ProblemsProps } from '@shaulavo/workbench/editor/lsp'

export function fixtureProject(): ProblemsProps['project'] {
  const files = { changed: createSubscribable(0), incomplete: false, reconciling: false }
  return {
    files,
    async check() {
      const items = Array.from({ length: 200 }, (_, i) => ({
        path: 'lib.ts',
        line: i + 1,
        column: 5,
        message: 'Unknown name',
        warning: false,
      }))
      return { items, files: 1, skipped: 0 }
    },
  }
}
