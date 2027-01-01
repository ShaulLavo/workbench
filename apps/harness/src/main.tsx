import '@shaulavo/workbench/reset.css'
import './harness.css'
import { createSplitPane } from '@shaulavo/workbench/split'

import { StrictMode, useState } from 'react'
import { SplitPane } from '@shaulavo/workbench'
import { createRoot } from 'react-dom/client'
import { HarnessApp } from './HarnessApp'

function OptionalPreview() {
  const [open, setOpen] = useState(true)
  return (
    <SplitPane
      label='Resize optional preview'
      first={
        <article>
          <button type='button' onClick={() => setOpen(!open)}>
            Toggle preview
          </button>
        </article>
      }
      second={open ? <section /> : null}
    />
  )
}

const root = document.getElementById('root')
const renameVersion = new URLSearchParams(location.search).get('editor-rename')
if (root && location.search === '?split-preview') {
  const frame = document.createElement('iframe')
  frame.title = 'Sandboxed preview'
  frame.sandbox.add('allow-scripts')
  frame.srcdoc = '<p>Preview</p>'
  frame.style.height = '100%'
  const neighbor = frame.cloneNode() as HTMLIFrameElement
  neighbor.title = 'Neighbor preview'
  neighbor.style.width = '20%'
  root.style.display = 'flex'
  root.append(
    createSplitPane({
      first: document.createElement('article'),
      second: frame,
      label: 'Resize sandbox',
    }),
    neighbor,
  )
} else if (root && location.search === '?optional-preview') {
  createRoot(root).render(<OptionalPreview />)
} else if (root && renameVersion) {
  const { RenameFixture } = await import('./rename-fixture')
  createRoot(root).render(
    <StrictMode>
      <RenameFixture version={Number(renameVersion)} />
    </StrictMode>,
  )
} else if (root) {
  createRoot(root).render(
    <StrictMode>
      <HarnessApp hostKind='plain' initialMode='light' />
    </StrictMode>,
  )
}
