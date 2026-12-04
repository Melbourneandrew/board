// `inspect`: the inspector's page, as you, until Ctrl-C. Only the standalone `board` has it
// (`local.ts`), and loads it only when it runs, with the page it's installed with.
import { cp, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { page as installed } from '../inspect/page.ts'
import { startInspector } from '../inspect/server.ts'
import { Failed, type CommandContext } from './main.ts'
import { who } from './format.ts'

/** Until Ctrl-C or a SIGTERM, whichever comes first: then neither is listened for. */
export const stopped = () =>
  new Promise<void>((resolve) => {
    const done = () => {
      process.off('SIGINT', done)
      process.off('SIGTERM', done)
      resolve()
    }
    process.once('SIGINT', done)
    process.once('SIGTERM', done)
  })

/** The page to serve, before anything starts: an install without one says so, and serves nothing. */
async function pageOf(): Promise<string> {
  const found = await installed()
  if (found === null)
    throw new Failed({
      class: 'unknown',
      reason: 'no_inspector_page',
      message: "The inspector's page isn't installed with this CLI.",
      next: [{ instruction: 'Reinstall or update the CLI' }],
    })
  return found
}

/** The hosts `--allow-host`, or `--tailscale`, names: each a host, with its port when that isn't its scheme's default. */
export function allowedHosts({ flags, usage }: Pick<CommandContext, 'flags' | 'usage'>, flag: 'allow-host' | 'tailscale' = 'allow-host'): string[] {
  const hosts = flags[flag] ?? []
  const bad = hosts.find((host) => !/^[a-z0-9.-]+(:\d+)?$/i.test(host))
  if (bad !== undefined) throw usage(`--${flag} takes a host, with a port if it isn't the default, like box.tailnet.ts.net: not ${bad}.`)
  // Written with a scheme's own port, it's the host without it too: that's how a browser sends it.
  return [...new Set(hosts.flatMap((host) => [host, host.replace(/:(443|80)$/, '')]))]
}

/** The page's source, `inspector/` in board's package: beside `dist`, or beside `src` when running from source. */
const SOURCES = [
  ['..', 'inspector'],
  ['..', '..', 'inspector'],
].map((up) => new URL(`${up.join('/')}/`, import.meta.url))

/** Where the page's source is installed, and the files in it. */
async function sourceOf(): Promise<{ dir: string; files: string[] }> {
  for (const url of SOURCES) {
    const dir = fileURLToPath(url)
    const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    if (files.includes('App.tsx')) return { dir, files }
  }
  throw new Failed({
    class: 'unknown',
    reason: 'no_inspector_source',
    message: "The inspector's source isn't installed with this CLI.",
    next: [{ instruction: 'Reinstall or update the CLI' }],
  })
}

/**
 * `inspect --source <dir>`: the page's source, copied into a directory of yours to change. It
 * serves nothing and asks nothing of a board, and it never writes where there are files already.
 */
async function copySource(to: string, { flags, out, usage }: CommandContext): Promise<number> {
  const serving = (['port', 'no-open', 'allow-host'] as const).find((name) => flags[name] !== undefined)
  if (serving) throw usage(`--source copies the page's source and serves nothing: it doesn't go with --${serving}.`)
  const { dir, files } = await sourceOf()
  const there = await readdir(to).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : error.code === 'ENOTDIR' ? null : Promise.reject(error)))
  if (there === null || there.length > 0)
    throw new Failed({
      class: 'usage',
      reason: there === null ? 'not_a_directory' : 'directory_not_empty',
      message: there === null ? `${to} is a file, and --source takes a directory.` : `${to} has files in it, and inspect --source keeps them.`,
      next: [{ instruction: "Pass a directory that's empty, or that isn't there yet" }],
    })
  // One entry at a time: copying the folder whole refuses a directory that's there, empty or not, on some Node versions.
  await mkdir(to, { recursive: true })
  for (const name of await readdir(dir)) await cp(join(dir, name), join(to, name), { recursive: true, force: false, errorOnExist: true })
  // What the page imports, as its README says to install it.
  const install = (await readFile(join(dir, 'README.md'), 'utf8')).split('\n').find((line) => line.startsWith('npm i '))
  if (flags.json) return out(JSON.stringify({ path: to, files: files.length, ...(install ? { install } : {}), outcome: 'copied' })), 0
  out(`copied  ${to}  ${files.length} files`)
  if (install) out(`\n    # what the page imports. Its README.md says how to start it.\n    ${install}`)
  return 0
}

export async function inspect(context: CommandContext): Promise<number> {
  const { flags, out, usage, portFlag, client, openBrowser } = context
  if (flags.source !== undefined) return copySource(flags.source, context)
  const port = portFlag()
  const hosts = allowedHosts({ flags, usage })
  const page = await pageOf()
  const inspector = await startInspector({ client: client(), page, hosts, ...(port !== undefined ? { port } : {}) })
  out(`inspecting ${inspector.board} as ${who(inspector.me)} at ${inspector.url}  (Ctrl-C to stop)`)
  if (!flags['no-open']) openBrowser(inspector.url)
  await stopped()
  await inspector.close()
  return 0
}
