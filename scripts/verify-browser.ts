import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, webkit, type Browser } from 'playwright'
import { withVerifyServer } from './verify-server'

const engines = { chromium, webkit }
const hosts = [
  { url: '/', kind: 'plain' },
  { url: '/tailwind.html', kind: 'tailwind' },
] as const

async function captureHost(
  browser: Browser,
  baseUrl: string,
  evidenceDir: string,
  host: (typeof hosts)[number],
  errors: string[],
): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const report = (message: string) => errors.push(`${host.kind}: ${message}`)
  page.on('pageerror', (error) => report(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') report(`console.error: ${message.text()}`)
  })
  page.on('requestfailed', (request) =>
    report(`requestfailed: ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`),
  )

  const response = await page.goto(new URL(host.url, baseUrl).href, {
    waitUntil: 'domcontentloaded',
  })
  if (!response?.ok()) throw new Error(`Harness ${host.kind} returned HTTP ${response?.status()}`)
  await page.locator(`[data-testid="harness-ready"][data-host-kind="${host.kind}"]`).waitFor()
  await page.screenshot({ path: path.join(evidenceDir, `${host.kind}-host.png`) })
}

async function verify(engine: keyof typeof engines, doctor: boolean): Promise<void> {
  const evidenceRoot = path.join(os.tmpdir(), 'workbench-evidence')
  const stamp = new Date().toISOString().replace(/[:.]/g, '')
  await mkdir(evidenceRoot, { recursive: true })
  const evidenceDir = await mkdtemp(path.join(evidenceRoot, `${stamp}-look-${engine}-`))
  const errors: string[] = []
  console.log(`Evidence directory: ${evidenceDir}`)
  try {
    await withVerifyServer('harness', async (baseUrl) => {
      const browser = await engines[engine].launch()
      try {
        if (doctor)
          console.log(
            `Doctor: Bun ${Bun.version}, ${engine} ${browser.version()}, harness at ${baseUrl}`,
          )
        for (const host of hosts) await captureHost(browser, baseUrl, evidenceDir, host, errors)
        if (errors.length) throw new Error(errors.join('\n'))
      } finally {
        await browser.close()
      }
    })
  } catch (error) {
    if (!errors.length) errors.push(error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    await writeFile(
      path.join(evidenceDir, 'observed.json'),
      JSON.stringify({ engine, errors }, null, 2),
    )
    await writeFile(
      path.join(evidenceDir, 'summary.md'),
      `# verify-workbench (look, ${engine})\n\nErrors: ${errors.length}\n`,
    )
  }
  console.log('Errors: 0')
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { engine: { type: 'string', default: 'chromium' }, doctor: { type: 'boolean' } },
})
const engine = values.engine
if (positionals.length > 1 || (positionals.length === 1 && positionals[0] !== 'look')) {
  throw new Error('Usage: bun run verify:browser look [--engine chromium|webkit] [--doctor]')
}
if (engine !== 'chromium' && engine !== 'webkit')
  throw new Error(`Unknown browser engine: ${engine}`)
await verify(engine, values.doctor ?? false)
