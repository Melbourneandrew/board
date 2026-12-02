import { Bell, BellRing, Ellipsis } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InboxItemView } from '../../api/routes.ts'
import * as board from './board.ts'
import { Avatar } from './message.tsx'
import { Ago, here, Link, navigate, useTypeToFocus, type Where } from './nav.tsx'
import { followKey, inboxRows, itemId, itemNamed, itemShows, namesOf, nextUnread, snoozedAt, unreadIn, type InboxList, type State } from './store.ts'
import { ContextMenuArea, Header, Menu, MenuItem, MenuSeparator, nativeMenu } from './ui.tsx'
import { authorName, firstLine, until, withNames } from './words.ts'

// Your inbox: what reached whoever the page reads as. Its list runs down the left, a row an item,
// the one something last arrived in first, and the item the page is at shows beside it with its
// thread. Nothing is read by being shown: you say what becomes of each, and that moves on.

const LISTS: readonly InboxList[] = ['all', 'unread', 'read', 'snoozed']

const EMPTY: Record<InboxList, string> = {
  all: 'nothing here yet: a mention arrives here, and so does what is written where you follow',
  unread: 'nothing unread',
  read: 'nothing read',
  snoozed: 'nothing snoozed',
}

/** When a snooze ends, by what it's called: a time from `now`, in this browser's zone. */
export const LATER: [string, (now: Date) => Date][] = [
  ['for 3 hours', (now) => new Date(now.getTime() + 3 * 3_600_000)],
  ['until tomorrow', (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9)],
  ['for a week', (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7, 9)],
]

/** Where a pass through the inbox ends, in the address: no message has it for an ID. */
const END = 'end'

/** The inbox's address at an item, or at the end of a pass. */
const at = (item: InboxItemView | null) => here({ thread: null, params: { item: item ? itemId(item) : END } })

/** Whether the page is as narrow as a phone's: the list is the page there, until a row is opened. */
const narrow = () => typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches

export function Inbox(props: { state: State; now: number; lead: ReactNode; where: Where; thread: (item: InboxItemView, why: string) => ReactNode }) {
  const { state, where, now } = props
  const list = LISTS.find((name) => name === where.params.get('show')) ?? 'all'
  const { reader, refused, older } = state.inbox
  useEffect(() => {
    void board.loadInboxList(list)
  }, [list, reader])
  const rows = inboxRows(state, list, now)
  const names = useMemo(() => namesOf(state), [state.actors])
  const [reading, setReading] = useState(false)
  // A list's first page isn't in until the board says where it ends.
  const loading = older[list] === undefined
  // The board's count: what's unread in the whole inbox, past what the page holds too.
  const left = unreadIn(state, now).total

  const asked = where.params.get('item')
  const item = asked === null || asked === END ? undefined : itemNamed(state, asked)
  // The item as it stood when it was shown: what arrives in it since doesn't move where the page is.
  const shown = useRef<InboxItemView | null>(null)
  if (item && (shown.current === null || itemId(shown.current) !== itemId(item))) shown.current = item
  if (!item) shown.current = null

  // The page is always at an item: with none named, or one that's gone, the first unread, or else the list's first.
  const listed = older.all !== undefined
  useEffect(() => {
    if (!listed || refused !== null || item || asked === END) return
    const first = narrow() ? null : (nextUnread(board.getState(), null, Date.now()) ?? inboxRows(board.getState(), list, Date.now())[0] ?? null)
    if (first) navigate(at(first), true)
    else if (asked !== null) navigate(here({ params: { item: null } }), true)
  }, [listed, refused, asked, item === undefined, rows.length > 0])

  /** On to the next unread item after this one, or to the end of the pass: past what the page holds, the unread list's next page says. */
  const move = () => void board.nextUnread(shown.current).then((next) => navigate(at(next)))
  const read = () => {
    if (item && item.unread > 0) void board.markRead(itemId(item))
    move()
  }
  const remove = () => {
    if (item) void board.removeFromInbox(item)
    move()
  }
  const snooze = (until: Date) => {
    if (item) void board.snooze(itemId(item), until)
    move()
  }
  /** Up or down the list, changing nothing. */
  const step = (by: number) => {
    const here = item ? rows.findIndex((row) => itemId(row) === itemId(item)) : -1
    const next = rows[here === -1 ? 0 : here + by]
    if (next) navigate(at(next))
  }

  // A key for each: right reads and left keeps it unread, both moving on, and up and down walk the list. Typing still starts a reply.
  const keys = useRef({ read, move, remove, step })
  keys.current = { read, move, remove, step }
  const acting = item !== undefined
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const target = event.target as HTMLElement
      if (target !== document.body && target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"], [role="listbox"]')) return
      if (event.key === 'ArrowDown') keys.current.step(1)
      else if (event.key === 'ArrowUp') keys.current.step(-1)
      else if (!acting) return
      else if (event.key === 'ArrowRight') keys.current.read()
      else if (event.key === 'ArrowLeft') keys.current.move()
      else if (event.key === 'Backspace' || event.key === 'Delete') keys.current.remove()
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [acting])
  useTypeToFocus('thread')

  /** The way back to the list, where the page is too narrow to show it beside what's open: an item, or the end of a pass. */
  const back = (
    <Link to={here({ params: { item: null } })} className="clear inbox-back">
      list
    </Link>
  )
  return (
    <>
      <Header title="inbox" meta={refused !== null || !listed ? undefined : left === 0 ? 'nothing unread' : `${left} unread`} live={state.live} lead={props.lead}>
        {item ? (
          <span className="inbox-acts">
            {back}
            {item.unread > 0 ? (
              <button className="act" title="keep it unread, and go on to the next unread (←)" onClick={move}>
                ← keep unread
              </button>
            ) : (
              <button className="act" onClick={() => void board.markUnread(itemId(item))}>
                mark unread
              </button>
            )}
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
            <button className="act primary" title={item.unread > 0 ? 'read it, and go on to the next unread (→)' : 'on to the next unread (→)'} onClick={read}>
              {item.unread > 0 ? 'read →' : 'next →'}
            </button>
          </span>
        ) : asked === END ? (
          back
        ) : null}
      </Header>
      {refused !== null ? (
        // A board that keeps no inboxes: its own words, where the inbox would be.
        <p className="empty error">{refused}</p>
      ) : (
        <div className={`inbox${item || asked === END ? ' at' : ''}`}>
          <div className="inbox-list">
            <nav className="tabs plain">
              {LISTS.map((name) => (
                <Link key={name} to={here({ params: { show: name === 'all' ? null : name } })} className="tab" current={list === name}>
                  {name}
                </Link>
              ))}
            </nav>
            <div className="page">
              {rows.length === 0 ? (
                <p className="empty">{loading ? 'loading…' : EMPTY[list]}</p>
              ) : (
                <div className="inbox-items">
                  {rows.map((row) => (
                    <InboxRow key={`${row.thread} ${row.message ?? ''}`} item={row} state={state} names={names} now={now} open={item !== undefined && itemId(row) === itemId(item)} />
                  ))}
                </div>
              )}
              {older[list] && (
                <button
                  className="clear more"
                  disabled={reading}
                  onClick={() => {
                    setReading(true)
                    void board.olderInbox(list).finally(() => setReading(false))
                  }}
                >
                  load older
                </button>
              )}
            </div>
          </div>
          <div className="inbox-at">
            {item ? (
              props.thread(item, [...item.reasons, ...(item.unread > 0 ? [`${item.unread} new`] : [])].join(' · '))
            ) : asked === END ? (
              <div className="inbox-end">
                <p>{left === 0 ? 'nothing unread' : `${left} still unread`}</p>
                {left > 0 && (
                  <button className="act" onClick={() => void board.nextUnread(null).then((next) => navigate(at(next)))}>
                    go again
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </>
  )
}

/** One item in the list: who wrote it, where, what it says, and why it's here. Opens it beside the list, which reads nothing. */
function InboxRow({ item, state, names, now, open }: { item: InboxItemView; state: State; names: Record<string, string>; now: number; open: boolean }) {
  /** A message's first line, as it reads. */
  const line = (text: string) => firstLine(withNames(text, names))
  // The message an item is, when it was added by itself; a thread is told by its first.
  const { first, last } = itemShows(state, item)
  const shown = item.message === null ? first : last
  const latest = item.message === null && last.id !== first.id ? last : null
  const id = itemId(item)
  const unread = item.unread > 0
  const snoozed = snoozedAt(item, now)
  const followed = state.inbox.follows?.[followKey({ thread: item.thread })]
  const go = () => navigate(at(item))
  const menu = (
    <>
      <MenuItem onClick={() => void (unread ? board.markRead(id) : board.markUnread(id))}>{unread ? 'mark read' : 'mark unread'}</MenuItem>
      <MenuSeparator />
      {snoozed ? (
        <MenuItem onClick={() => void board.snooze(id, null)}>end snooze</MenuItem>
      ) : (
        LATER.map(([name, when]) => (
          <MenuItem key={name} onClick={() => void board.snooze(id, when(new Date()))}>
            snooze {name}
          </MenuItem>
        ))
      )}
      <MenuSeparator />
      {state.inbox.follows !== null && (
        <MenuItem onClick={() => void board.setFollowing({ thread: item.thread }, !followed)}>{followed ? 'unfollow thread' : 'follow thread'}</MenuItem>
      )}
      <MenuItem danger onClick={() => void board.removeFromInbox(item)}>
        remove from inbox
      </MenuItem>
    </>
  )
  const who = authorName(shown)
  return (
    <ContextMenuArea menu={menu}>
      <div
        className={`inbox-item${unread ? ' unread' : ''}`}
        role="link"
        tabIndex={0}
        aria-current={open ? 'true' : undefined}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('a, button, [role="menu"]')) go()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.target === event.currentTarget) go()
        }}
      >
        <i className="dot" title={unread ? `${item.unread} unread` : undefined} />
        <Avatar name={who} url={shown.author?.avatar} size={28} />
        <span className="inbox-text" {...nativeMenu}>
          <span className="inbox-head">
            <span className="who">{who}</span>
            <span className="inbox-where">#{item.first.channel}</span>
            <Ago iso={item.at} />
          </span>
          <span className="inbox-title">{shown.deleted ? 'message removed' : line(shown.text) || (shown.attachments ?? []).map((file) => file.name).join(', ')}</span>
          {latest && !latest.deleted && (
            <span className="inbox-latest">
              {authorName(latest)}: {line(latest.text)}
            </span>
          )}
          <span className="inbox-why">
            {item.reasons.join(' · ')}
            {unread && ` · ${item.unread} new`}
            {snoozed && ` · back ${until(item.snoozed!, now)}`}
          </span>
        </span>
        <Menu trigger={<Ellipsis size={15} strokeWidth={1.75} />} title="more">
          {menu}
        </Menu>
      </div>
    </ContextMenuArea>
  )
}

/** Whether you follow a channel or a thread, and the way to: what's written there reaches your inbox. Nothing, until the board has said what you follow. */
export function FollowToggle({ what, state }: { what: board.Followed; state: State }) {
  const follows = state.inbox.follows
  if (follows === null) return null
  const follow = follows[followKey(what)]
  const noun = 'channel' in what ? `#${what.channel}` : 'this thread'
  const why = follow?.by === 'posted' ? ', since you posted in it' : follow?.by === 'mentioned' ? ', since you were mentioned in it' : ''
  const title = follow ? `following ${noun}${why}: unfollow` : `follow ${noun}: what's written here reaches your inbox`
  return (
    <button className={`tool${follow ? ' on' : ''}`} aria-pressed={follow !== undefined} title={title} onClick={() => void board.setFollowing(what, !follow)}>
      {follow ? <BellRing size={15} strokeWidth={1.75} /> : <Bell size={15} strokeWidth={1.75} />}
    </button>
  )
}
