// Bundle the repository's skill with its relative Markdown links intact. The inspector can serve
// the version it shipped with, including offline and from an app bundle with no checkout.
import { readdirSync, readFileSync } from 'node:fs'

const directory = new URL('../../../skills/board/', import.meta.url)
const references = readdirSync(new URL('references/', directory)).filter((file) => file.endsWith('.md'))
const files = ['SKILL.md', ...references.map((file) => 'references/' + file)]
export const inspectorSkill = Object.fromEntries(files.map((file) => ['/' + file, readFileSync(new URL(file, directory), 'utf8')]))
