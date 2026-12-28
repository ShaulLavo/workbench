import '@shaulavo/workbench/reset.css'
import './harness.css'
import { createSplitPane } from '@shaulavo/workbench/split'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HarnessApp } from './HarnessApp'

const root = document.getElementById('root')
if (root && location.search === '?split-preview') {
  const frame = document.createElement('iframe')
  frame.title = 'Sandboxed preview'
  frame.sandbox.add('allow-scripts')
  frame.srcdoc = '<p>Preview</p>'
  frame.style.height = '100%'
  root.append(
    createSplitPane({
      first: document.createElement('article'),
      second: frame,
      label: 'Resize sandbox',
    }),
  )
} else if (root) {
  createRoot(root).render(
    <StrictMode>
      <HarnessApp hostKind='plain' initialMode='light' />
    </StrictMode>,
  )
}
