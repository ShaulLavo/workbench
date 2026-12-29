import { expect, test, vi } from 'vitest'
import { notifyProjectFileChanges } from '../lsp/watched-files'
import { ProjectPaths } from '../lsp/paths'

test('a single watched batch reports both ends of a move and includes dependency changes', async () => {
  const notify = vi.fn(async () => {})
  await notifyProjectFileChanges({ notify }, '/repo/', [
    { path: '/repo/old.ts', type: 'rename', exists: false },
    { path: '/repo/new #.ts', type: 'rename', exists: true },
    { path: '/repo/new #.ts', type: 'change', exists: true },
    { path: '/repo/node_modules/lib/x', type: 'change', exists: true },
    { path: '/repo/gone', type: 'change', exists: false },
    { path: '/repo/s/.git/index', type: 'change', exists: true },
    { path: '/repo-other/main.ts', type: 'change', exists: true },
  ])
  expect(notify).toHaveBeenCalledExactlyOnceWith('workspace/didChangeWatchedFiles', {
    changes: [
      { uri: 'file:///repo/old.ts', type: 3 },
      { uri: 'file:///repo/new%20%23.ts', type: 1 },
      { uri: 'file:///repo/node_modules/lib/x', type: 2 },
      { uri: 'file:///repo/gone', type: 3 },
    ],
  })
})

test('empty or out-of-scope batches send nothing', async () => {
  const notify = vi.fn(async () => {})
  await notifyProjectFileChanges({ notify }, '/repo', [
    { path: '/repo/../other', type: 'rename', exists: true },
    { path: '/repo/', type: 'change', exists: true },
  ])
  expect(notify).not.toHaveBeenCalled()
})

test('URI lookup requires the same root and exact escaping of every segment', () => {
  const paths = new ProjectPaths('/my repo')
  const path = 'src/café (2)#50%?.ts'
  expect(paths.path(paths.uri(path))).toBe(path)
  expect(paths.path('file:///my%20repo2/x.ts')).toBeUndefined()
  const root = new ProjectPaths('/')
  for (const uri of [
    'file://host/a.ts',
    'file:/src/a.ts',
    'file:///a.ts?x',
    'file:///..%2Fa.ts',
    'file:///a/../b.ts',
    'file:///a%5Cb.ts',
    'file:///.git/name.ts',
    'file:///%00.ts',
    'file:///%XX',
    'https://example.com/x.ts',
    'file:///%78.ts',
  ])
    expect(root.path(uri)).toBeUndefined()
})
