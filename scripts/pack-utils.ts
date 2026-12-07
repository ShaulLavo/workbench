import { spawnSync } from 'node:child_process'

export function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

export function run(cmd: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(
      `Command failed (${cmd} ${args.join(' ')}):\n${result.stdout}\n${result.stderr}`,
    )
  }
  return result.stdout.trim()
}
