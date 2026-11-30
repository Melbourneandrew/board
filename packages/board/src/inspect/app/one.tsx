import { useEffect, useRef, type ReactNode } from 'react'
import type { InboxItemView } from '../../api/routes.ts'
import * as board from './board.ts'
import { LATER } from './inbox.tsx'
import { here, Link, navigate, useTypeToFocus, type Where } from './nav.tsx'
import { inboxRows, itemId, itemNamed, nextUnread, type State } from './store.ts'
import { Header, Menu, MenuItem } from './ui.tsx'

// Your inbox, one item at a time: what's unread, in the list's order, each with its thread in full.
// Nothing is read by being shown: you say what becomes of each, and that moves on to the next.

/** Where a pass starts, before an item is named, and where it ends. No message has either for an ID. */
export const START = 'start'
const END = 'end'

/** The address of the pass at an item, or at its end. */
const at = (item: InboxItemView | null) => here({ thread: null, params: { one: item ? itemId(item) : END } })

export function OneByOne(props: { state: State; now: number; lead: ReactNode; where: Where; thread: (item: InboxItemView, why: string) => ReactNode }) {
  const { state, now } = props
  const asked = props.where.params.get('one') ?? START
  const { reader, refused, older } = state.inbox
  useEffect(() => {
    void board.loadInboxList('unread')
  }, [reader])
  // The list isn't known until the board has answered its first page.
  const listed = older.unread !== undefined || refused !== null
  const item = asked === START || asked === END ? undefined : itemNamed(state, asked)
  // The item as it stood when it was shown: what arrives in it since doesn't move where the pass is.
  const shown = useRef<InboxItemView | null>(null)
  if (item && (shown.current === null || itemId(shown.current) !== itemId(item))) shown.current = item
  if (!item) shown.current = null
  const left = inboxRows(state, 'unread', now).length

  // A pass starts at the first unread item, and one whose item is gone goes on from the top.
  useEffect(() => {
    if (!listed || item || asked === END) return
    navigate(at(nextUnread(board.getState(), null, Date.now())), true)
  }, [listed, asked, item === undefined])

  /** On to the next unread item after this one, or to the end. */
  const move = () => navigate(at(nextUnread(board.getState(), shown.current, Date.now())))
  const read = () => {
    if (!item) return
    if (item.unread > 0) void board.markRead(itemId(item))
    move()
  }
  const remove = () => {
    if (!item) return
    void board.removeFromInbox(item)
    move()
  }
  const snooze = (until: Date) => {
    if (!item) return
    void board.snooze(itemId(item), until)
    move()
  }
  const leave = () => navigate(here({ thread: null, params: { one: null } }))

  // A key for each: right reads, left keeps it unread, both move on. Typing still starts a reply.
  const act = useRef({ read, move, remove, leave })
  act.current = { read, move, remove, leave }
  const acting = item !== undefined
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const target = event.target as HTMLElement
      if (target !== document.body && target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"], [role="listbox"]')) return
      if (event.key === 'Escape') return act.current.leave()
      if (!acting) return
      if (event.key === 'ArrowRight') act.current.read()
      else if (event.key === 'ArrowLeft') act.current.move()
      else if (event.key === 'Backspace' || event.key === 'Delete') act.current.remove()
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [acting])
  useTypeToFocus('thread')

  return (
    <>
      <Header title="inbox" meta={refused === null && listed && left > 0 ? `one by one · ${left} unread` : 'one by one'} live={state.live} lead={props.lead}>
        {item && (
          <span className="one-acts">
            <button className="act" title="keep it unread, and go on (←)" onClick={move}>
              ← keep unread
            </button>
            <Menu trigger="snooze" title="hide it for a while, and go on" className="act">
              {LATER.map(([name, when]) => (
                <MenuItem key={name} onClick={() => snooze(when(new Date()))}>
                  {name}
                </MenuItem>
              ))}
            </Menu>
            <button className="act" title="take it out of your inbox, and go on (delete)" onClick={remove}>
              remove
            </button>
            <button className="act primary" title="read it, and go on (→)" onClick={read}>
              read →
            </button>
          </span>
        )}
        <Link to={here({ thread: null, params: { one: null } })} className="clear" title="back to the list (esc)">
          list
        </Link>
      </Header>
      {refused !== null ? (
        <p className="empty error">{refused}</p>
      ) : item ? (
        props.thread(item, [...item.reasons, ...(item.unread > 0 ? [`${item.unread} new`] : ['read'])].join(' · '))
      ) : asked === END ? (
        <div className="one-end">
          <p>{left === 0 ? 'nothing unread' : `${left} still unread`}</p>
          {left > 0 && (
            <button className="act" onClick={() => navigate(at(nextUnread(board.getState(), null, Date.now())))}>
              go again
            </button>
          )}
        </div>
      ) : (
        <p className="empty">loading…</p>
      )}
    </>
  )
}
