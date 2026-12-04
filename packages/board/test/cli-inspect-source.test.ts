import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLI, tmp } from './cli-harness.ts'

// `vb inspect --source <dir>`, as a subprocess: the page's source, copied for an app to start from.

/** The folder board's package ships, and the CLI as it's built into the package. */
const SHIPPED = join(import.meta.dirname, '../inspector')
const BUILT = join(import.meta.dirname, '../dist/cli.mjs')

/** Runs `inspect` in `cwd`. No board answers at its URL, and the home it's given holds no login. */
async function inspect(cwd: string, args: string[], cli = CLI) {
  const home = await tmp('board-home-')
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [cli, 'inspect', ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, BOARD_URL: 'http://127.0.0.1:1/api/board' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
    child.stdin.end()
  })
}

/** Every file under `dir`, by its path in it, with what it holds. */
async function filesIn(dir: string): Promise<Record<string, string>> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
  return Object.fromEntries(await Promise.all(files.sort().map(async (file) => [file.slice(dir.length + 1), await readFile(file, 'utf8')] as const)))
}

describe('vb inspect --source', () => {
  it.each([
    ['from source', CLI],
    ['as installed', BUILT],
  ])("copies the page's source into a directory, with no board to ask: %s", async (_, cli) => {
    const cwd = await tmp('board-source-')
    const shipped = await filesIn(SHIPPED)
    const copied = await inspect(cwd, ['--source', './inspector'], cli)
    // The line to paste is the copy's own README's: what the page imports.
    const install = shipped['README.md']!.split('\n').find((line) => line.startsWith('npm i '))
    expect(install).toContain(' @vercel/board ')
    expect(copied).toEqual({
      code: 0,
      stderr: '',
      stdout: `copied  ./inspector  ${Object.keys(shipped).length} files\n\n    # what the page imports. Its README.md says how to start it.\n    ${install}\n`,
    })
    expect(await filesIn(join(cwd, 'inspector'))).toEqual(shipped)
  })

  it('keeps what a directory already holds', async () => {
    const cwd = await tmp('board-source-')
    await mkdir(join(cwd, 'mine'))
    await writeFile(join(cwd, 'mine', 'App.tsx'), 'mine')
    expect(await inspect(cwd, ['--source', 'mine'])).toEqual({
      code: 2,
      stdout: '',
      stderr: "error: mine has files in it, and inspect --source keeps them.\n\n  Pass a directory that's empty, or that isn't there yet\n",
    })
    expect(await filesIn(join(cwd, 'mine'))).toEqual({ 'App.tsx': 'mine' })
    // A file is no directory to copy into, and stays as it is.
    expect(await inspect(cwd, ['--source', join('mine', 'App.tsx')])).toMatchObject({ code: 2, stdout: '', stderr: expect.stringMatching(/^error: mine\/App\.tsx is a file, and --source takes a directory\.\n/) })
    expect(await filesIn(join(cwd, 'mine'))).toEqual({ 'App.tsx': 'mine' })
  })

  it('copies into a directory that is there and empty, and says so as one JSON document', async () => {
    const cwd = await tmp('board-source-')
    await mkdir(join(cwd, 'empty'))
    const copied = await inspect(cwd, ['--source', 'empty', '--json'])
    const shipped = await filesIn(SHIPPED)
    expect(copied).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(copied.stdout)).toEqual({
      path: 'empty',
      files: Object.keys(shipped).length,
      install: shipped['README.md']!.split('\n').find((line) => line.startsWith('npm i ')),
      outcome: 'copied',
    })
    expect(await filesIn(join(cwd, 'empty'))).toEqual(shipped)
  })

  it("refuses what only serving takes, and writes nothing", async () => {
    const cwd = await tmp('board-source-')
    for (const serving of [['--port', '0'], ['--no-open'], ['--allow-host', 'box.example.com']]) {
      expect(await inspect(cwd, ['--source', 'inspector', ...serving])).toMatchObject({
        code: 2,
        stdout: '',
        stderr: expect.stringMatching(new RegExp(`^error: --source copies the page's source and serves nothing: it doesn't go with ${serving[0]}\\.\\n`)),
      })
    }
    expect(existsSync(join(cwd, 'inspector'))).toBe(false)
  })
})
