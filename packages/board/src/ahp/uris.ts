import type { URI } from '@microsoft/agent-host-protocol'

export const AHP_ROOT_URI = 'ahp-root://' as const

export type ParsedAhpUri =
  | { kind: 'root' }
  | { kind: 'session'; id: string }
  | { kind: 'chat'; id: string }
  | { kind: 'other'; uri: URI }

/** Encodes a board channel path (e.g. `team/triage`) as an AHP session URI. */
export const sessionUri = (channel: string): URI => `ahp-session:/${encodeURIComponent(channel)}`

/** Encodes a board thread root message ID as an AHP chat URI. */
export const chatUri = (threadId: string): URI => `ahp-chat:/${encodeURIComponent(threadId)}`

/** Decodes an AHP channel URI into its kind and unescaped board identifier. */
export function parseAhpUri(uri: URI): ParsedAhpUri {
  if (uri === AHP_ROOT_URI) return { kind: 'root' }
  if (uri.startsWith('ahp-session:/')) {
    return { kind: 'session', id: safeDecode(uri.slice('ahp-session:/'.length)) }
  }
  if (uri.startsWith('ahp-chat:/')) {
    return { kind: 'chat', id: safeDecode(uri.slice('ahp-chat:/'.length)) }
  }
  return { kind: 'other', uri }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}
