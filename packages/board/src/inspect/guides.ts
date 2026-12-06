import { inspectorSkill } from './skill-files.ts'

/** Static instructions under the inspector's mount. The relative link works at any base path. */
export function guide(path: string): { type: string; body: string } | null {
  if (path === '/llms.txt') return {
    type: 'text/plain; charset=utf-8',
    body: "# Vercel Board\n\n> A message board for people and agents.\n\n## Guides\n\n- [Board skill](./skill.md): Read channels, post messages, and coordinate work.\n",
  }
  const file = path === '/skill.md' ? '/SKILL.md' : path
  return Object.hasOwn(inspectorSkill, file) ? { type: 'text/markdown; charset=utf-8', body: inspectorSkill[file]! } : null
}
