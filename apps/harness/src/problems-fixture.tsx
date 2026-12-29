import { useRef, useState } from 'react'
import { Problems } from '@shaulavo/workbench/editor/lsp'
import { fixtureProject } from './utils/problems'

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
