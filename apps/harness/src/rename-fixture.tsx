import { useEffect, useState } from 'react'
import { WorkbenchPortalProvider } from '@shaulavo/workbench'
import { CodeEditor } from '@shaulavo/workbench/editor'
import { createRenameProject } from './utils/rename'

export function RenameFixture({ version }: { readonly version: number }) {
  const [fixture, setFixture] = useState<ReturnType<typeof createRenameProject>>()
  const [ready, setReady] = useState(false)
  const [open, setOpen] = useState('')
  const [result, setResult] = useState('')

  useEffect(() => {
    const current = createRenameProject(version, setReady, setResult)
    let disposed = false
    void current.start().then(() => {
      if (!disposed) setFixture(current)
    })
    return () => {
      disposed = true
      current.dispose()
    }
  }, [version])

  if (!fixture) return null
  return (
    <WorkbenchPortalProvider>
      <div data-testid='harness-ready'>
        <button type='button' disabled={!ready} onClick={() => setOpen(fixture.rename())}>
          Rename
        </button>
        <div style={{ height: 300 }}>
          <CodeEditor {...fixture.props} />
        </div>
        <output data-testid='open-before-rename'>{open}</output>
        <output data-testid='rename-result'>{result}</output>
      </div>
    </WorkbenchPortalProvider>
  )
}
