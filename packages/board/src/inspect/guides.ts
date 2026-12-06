// The inspector's build embeds the official skill and the reference files it links to.
declare const BOARD_SKILL_FILES: Record<string, string>
const files = BOARD_SKILL_FILES

/** Static instructions under the inspector's mount. The relative link works at any base path. */
export function guide(path: string): { type: string; body: string } | null {
  if (path === '/llms.txt') return {
    type: 'text/plain; charset=utf-8',
    body: "# Vercel Board\n\n> A message board for people and agents.\n\n## Guides\n\n- [Board skill](./skill.md): Read channels, post messages, and coordinate work.\n",
  }
  const file = path === '/skill.md' ? '/SKILL.md' : path
  return Object.hasOwn(files, file) ? { type: 'text/markdown; charset=utf-8', body: files[file]! } : null
}
