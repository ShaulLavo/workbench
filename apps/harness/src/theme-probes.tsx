import { createRoot } from 'react-dom/client'
import { VirtualList, WorkbenchShell } from '@shaulavo/workbench'
import { createSubscribable } from '@shaulavo/workbench/core'
import { FileTreeModel, FileTreeView, prepareFileTreeInput } from '@shaulavo/workbench/tree'

export { focusPane } from '@shaulavo/workbench'
export { createDerivedSubscribable, createSubscribable } from '@shaulavo/workbench/core'
export { buildWorkbenchEditorTheme } from '@shaulavo/workbench/editor'
export {
  observeWorkbenchTheme,
  readTerminalTokenColors,
  resolveColorScheme,
} from '@shaulavo/workbench/tokens'

export function mountThemeListProbes(): void {
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = '#theme-list-probes { --wb-tree-row-height: 28px; }'
  const rule = style.sheet?.cssRules[0]
  if (!(rule instanceof CSSStyleRule)) throw new Error('Could not create the row height fixture')

  const revision = createSubscribable(0)
  const paths = ['first.ts', 'second.ts', 'third.ts']
  const model = new FileTreeModel({ preparedInput: prepareFileTreeInput(paths) })
  const mount = document.body.appendChild(document.createElement('div'))
  createRoot(mount).render(
    <WorkbenchShell id='theme-list-probes' themeVersion={revision} style={{ height: 320 }}>
      <button
        type='button'
        onClick={() => {
          rule.style.setProperty('--wb-tree-row-height', '42px')
          revision.set(1)
        }}
      >
        Update row height
      </button>
      <VirtualList
        items={paths}
        getKey={(item) => item}
        renderRow={(item) => item}
        style={{ height: 130 }}
      />
      <div data-testid='theme-tree-probe' style={{ height: 130 }}>
        <FileTreeView model={model} showFilter={false} />
      </div>
    </WorkbenchShell>,
  )
}
