// The skill when running the CLI from source. The package build inlines these same files.
import { readdirSync, readFileSync } from 'node:fs'

const directory = new URL('../../../../skills/board/', import.meta.url)
const references = readdirSync(new URL('references/', directory)).filter((file) => file.endsWith('.md'))
const files = ['SKILL.md', ...references.map((file) => 'references/' + file)]
export const inspectorSkill = Object.fromEntries(files.map((file) => ['/' + file, readFileSync(new URL(file, directory), 'utf8')]))
