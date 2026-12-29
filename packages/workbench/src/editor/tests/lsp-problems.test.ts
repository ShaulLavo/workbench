import { expect, test } from 'vitest'
import {
  arrayLspLineStarts,
  LspRequestTimeoutError,
  LspWorkspace,
  type lsp,
  type LspPreparedDocumentSource,
  type LspRequestOptions,
} from '@singapore-editor/lsp'
import { checkProject, type ProjectProgress } from '../lsp/diagnostics'

const documentUri = (path: string) => 'file:///folder/' + path
const callers = Array.from({ length: 14 }, (_, i) => 'callers/child' + i + '.ts').concat('small.ts')

function project(
  read: (uri: string) => lsp.Diagnostic[] | Promise<lsp.Diagnostic[]> = () => [],
  paths = callers,
  skipped = 0,
) {
  const workspace = new LspWorkspace()
  const requested: string[] = []
  const abort = new AbortController()
  const client = {
    workspace,
    async request<T>(method: string, params?: unknown, options?: LspRequestOptions) {
      if (method !== 'textDocument/diagnostic' || options?.signal !== abort.signal)
        throw new Error('Unexpected request')
      const { textDocument } = params as lsp.DocumentDiagnosticParams
      requested.push(textDocument.uri)
      return { kind: 'full', items: await read(textDocument.uri) } as T
    },
  }
  const files = { sources: () => paths, skipped, uri: documentUri }
  function publish(uri: string) {
    const { document } = workspace.openDocumentSnapshot({
      languageId: 'typescript',
      uri,
      sourceRevision: 0,
      sourceSegment: {},
      lineStarts: arrayLspLineStarts([0]),
      textSnapshot: { length: 0, readRange: () => '', forEachTextChunk: () => {} },
    })
    return { document, isCurrent: () => true }
  }
  function open(
    path: string,
    prepare: (
      read: LspPreparedDocumentSource,
    ) => LspPreparedDocumentSource | Promise<LspPreparedDocumentSource>,
  ) {
    const uri = documentUri(path)
    const snapshot = publish(uri)
    workspace.registerDocumentSource({
      uri,
      runtimeSessionId: path,
      prepare: () => prepare(snapshot),
    })
  }
  return {
    open,
    requested,
    abort,
    workspace,
    publish,
    scan: (visible: string[] = [], progress?: ProjectProgress) =>
      checkProject(files, client, abort.signal, progress, visible),
  }
}

test('the first batch of closed callers waits for the latest open export', async () => {
  let delivered = false
  const observed: boolean[] = []
  const { open, requested, scan } = project(() => {
    observed.push(delivered)
    return []
  })
  const delivery = Promise.withResolvers<void>()
  open('small.ts', async (read) => {
    await delivery.promise
    delivered = true
    return read
  })
  const pending = scan()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(requested).toEqual([])
  delivery.resolve()
  const result = await pending
  expect(observed[0]).toBe(true)
  expect(requested[0]).toBe(documentUri('callers/child0.ts'))
  expect(result).toEqual({ files: 15, skipped: 0, items: [] })
})

test('a pane can be registered before its first document snapshot is published', async () => {
  const { workspace, publish, requested, scan } = project()
  const uri = documentUri('small.ts')
  const delivery = Promise.withResolvers<void>()
  workspace.registerDocumentSource({
    uri,
    runtimeSessionId: 'appearing',
    async prepare() {
      await delivery.promise
      return publish(uri)
    },
  })
  expect(workspace.documents).toEqual([])
  const pending = scan([uri])
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(requested).toEqual([])
  delivery.resolve()
  await pending
  expect(workspace.documents[0]?.uri).toBe(uri)
  expect(requested[0]).toBe(documentUri('callers/child0.ts'))
})

test('a waiting scan rechecks both panes before reading the first caller', async () => {
  const { open, requested, scan } = project()
  let current = true
  open('small.ts', (read) => ({ ...read, isCurrent: () => current }))
  const delivery = Promise.withResolvers<void>()
  open('types.d.ts', async (read) => {
    await delivery.promise
    return read
  })
  const pending = scan()
  current = false
  delivery.resolve()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(requested).toEqual([])
})

test('a cancelled scan releases a pending source without checking callers', async () => {
  const { open, requested, scan, abort } = project()
  const delivery = Promise.withResolvers<void>()
  open('small.ts', async (read) => {
    await delivery.promise
    return read
  })
  const pending = scan()
  abort.abort()
  try {
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(requested).toEqual([])
  } finally {
    delivery.resolve()
  }
})

test('a timed-out server stops a project scan before another batch', async () => {
  const reading = Promise.withResolvers<void>()
  const timeout = new LspRequestTimeoutError('textDocument/diagnostic')
  const { scan, requested } = project(async (uri) => {
    if (uri === documentUri('callers/child0.ts')) throw timeout
    await reading.promise
    return []
  })
  try {
    await expect(scan()).rejects.toBe(timeout)
    expect(requested.length).toBeGreaterThan(1)
    expect(requested).not.toContain(documentUri('small.ts'))
  } finally {
    reading.resolve()
  }
})

test('diagnostics preserve source order and plain text and drop hints and suggestions', async () => {
  const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 3 } }
  const { scan } = project(
    async (uri) => {
      if (uri === documentUri('last.js')) return [{ range, message: 'default severity' }]
      await Promise.resolve()
      return [
        { range, severity: 2, code: 12, message: { kind: 'markdown', value: '<a>xyz</a>' } },
        { range, severity: 3, message: 'info' },
        { range, severity: 4, code: 42, message: 'unused' },
      ]
    },
    ['file.js', 'last.js'],
  )
  expect((await scan()).items).toEqual([
    { path: 'file.js', line: 2, column: 3, code: 12, warning: true, message: '<a>xyz</a>' },
    { path: 'last.js', line: 2, column: 3, warning: false, message: 'default severity' },
  ])
})

test('cancellation stops a project scan between batches', async () => {
  const { abort, requested, scan } = project(() => {
    abort.abort()
    return []
  })
  await expect(scan()).rejects.toMatchObject({ name: 'AbortError' })
  expect(requested.length).toBeGreaterThan(0)
  expect(requested.length).toBeLessThan(callers.length)
})

test('progress and failures distinguish checked files from skipped sources', async () => {
  const paths = Array.from({ length: 25 }, (_, i) => 'file' + i + '.ts')
  const progress: number[][] = []
  let rejectAll = false
  const { scan } = project(
    (uri) => {
      if (rejectAll || uri === documentUri('file0.ts')) throw new Error('request failed')
      return []
    },
    paths,
    2,
  )
  const result = await scan([], (done, total) => progress.push([done, total]))
  expect(result).toEqual({ files: 24, skipped: 3, items: [] })
  expect(progress).toEqual([
    [12, 25],
    [24, 25],
  ])
  rejectAll = true
  await expect(scan()).rejects.toThrow('could not check')
})
