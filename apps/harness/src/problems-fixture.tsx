import { useRef, useState } from 'react'
import { createSubscribable } from '@shaulavo/workbench/core'
import { Problems, type ProblemsProps } from '@shaulavo/workbench/editor/lsp'

function fixtureProject(): ProblemsProps['project'] {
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

export function ProblemsFixture() {
  const [project] = useState(fixtureProject)
  const [location, setLocation] = useState('')
  const editor = useRef<HTMLInputElement>(null)
  return (
    <div data-testid='harness-ready'>
      <style>{'.fixture-problems [role=group] { height: 180px }'}</style>
      <input ref={editor} aria-label='Editor location' readOnly value={location} />
      <Problems
        className='fixture-problems'
        project={project}
        labels={{
          group: 'Project diagnostics',
          pending: 'Checking…',
          progress: (completed, total) => completed + '/' + total,
          summary: ({ items }) => items.length + ' problems',
        }}
        onFocusEditor={() => editor.current?.focus()}
        onOpen={({ path, line, column }) => setLocation([path, line, column].join(':'))}
      />
    </div>
  )
}
