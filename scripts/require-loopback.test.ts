import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkPackedFixtures } from './pack-check-browser'
import { interfaceNames, requireLoopback } from './require-loopback'

const PREFIX =
  'bun /work/heavy-runner/current/run.js --host local --class browser --net loopback workbench-browser -- env'

afterEach(() => {
  delete process.env.WB_TOKEN
})

test('refuses on the shared host when it can see more than loopback, naming the prefix', () => {
  expect(() => requireLoopback({ shared: true, interfaces: ['lo', 'eth0'] })).toThrow(
    `can see eth0.`,
  )
  expect(() => requireLoopback({ shared: true, interfaces: ['lo', 'eth0'] })).toThrow(
    `\n  ${PREFIX}\n`,
  )
})

test('starts on the shared host when only loopback is visible', () => {
  expect(() => requireLoopback({ shared: true, interfaces: ['lo'] })).not.toThrow()
})

test('starts anywhere else, whatever interfaces it can see', () => {
  expect(() =>
    requireLoopback({ shared: false, interfaces: ['lo', 'eth0', 'docker0'] }),
  ).not.toThrow()
})

test('never prints the environment', () => {
  process.env.WB_TOKEN = 'secret'
  let message = ''
  try {
    requireLoopback({ shared: true, interfaces: ['lo', 'eth0'] })
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toContain(PREFIX)
  expect(message).not.toContain('secret')
  expect(message).not.toContain('WB_TOKEN')
})

test('reads every interface name from /proc/net/dev, including ones that are down', () => {
  const table = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets',
    '    lo: 1234 10 0 0 0 0 0 0 1234 10',
    '  eth0: 0 0 0 0 0 0 0 0 0 0',
    'veth1a2b3c: 99 1 0 0 0 0 0 0 99 1',
  ].join('\n')
  expect(interfaceNames(table)).toEqual(['lo', 'eth0', 'veth1a2b3c'])
})

test("the pack check's browser stage refuses on the shared host and keeps the fixtures", async () => {
  const fixturesDir = mkdtempSync(path.join(os.tmpdir(), 'wb-loopback-fixtures-'))
  const sentinel = path.join(fixturesDir, 'packed-fixtures.json')
  writeFileSync(sentinel, '{}')
  try {
    const host = { shared: true, interfaces: ['lo', 'eth0'] }
    await expect(checkPackedFixtures(fixturesDir, undefined, host)).rejects.toThrow(
      `\n  ${PREFIX}\n`,
    )
    expect(existsSync(sentinel)).toBe(true)
  } finally {
    rmSync(fixturesDir, { recursive: true, force: true })
  }
})
