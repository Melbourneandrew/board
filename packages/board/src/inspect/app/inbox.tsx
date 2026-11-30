import { Bell, BellRing, Ellipsis } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { InboxItemView } from '../../api/routes.ts'
import * as board from './board.ts'
import { Ago, here, Link, navigate, pointAt, useTypeToFocus, type Where } from './nav.tsx'
import { followKey, inboxRows, namesOf, snoozedAt, type InboxList, type State } from './store.ts'
import { ContextMenuArea, Header, Menu, MenuItem, MenuSeparator, nativeMenu } from './ui.tsx'
import { authorName, firstLine, until, withNames } from './words.ts'

// Your inbox: what reached whoever the page reads as, a row an item, the one something last
// arrived in first. A row opens its thread, which reads it.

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

export function Inbox(props: { state: State; now: number; lead: ReactNode; where: Where }) {
  const { state, where } = props
  const asked = where.params.get('show')
  const list = LISTS.find((name) => name === asked) ?? 'all'
  const { reader, refused, older } = state.inbox
  useEffect(() => {
    void board.loadInboxList(list)
  }, [list, reader])
  const rows = inboxRows(state, list, props.now)
  const names = useMemo(() => namesOf(state), [state.actors])
  const [reading, setReading] = useState(false)
  // Typing lands in the open thread's reply, as anywhere on the page.
  useTypeToFocus('thread')
  // A list's first page isn't in until the board says where it ends.
  const loading = older[list] === undefined
  return (
    <>
      <Header title="inbox" meta={state.me?.profile ? `what reached ${state.me.profile}` : 'what reached you'} live={state.live} lead={props.lead} />
      <nav className="tabs plain">
        {LISTS.map((name) => (
          <Link key={name} to={here({ params: { show: name === 'all' ? null : name } })} className="tab" current={list === name}>
            {name}
          </Link>
        ))}
        {refused === null && (
          <span className="tab-actions">
            <Link to={here({ thread: null, params: { one: 'start', show: null } })} className="tab" title="what's unread, an item at a time">
              one by one
            </Link>
          </span>
        )}
      </nav>
      <div className="page">
        {refused !== null ? (
          // A board that keeps no inboxes: its own words, where the inbox would be.
          <p className="empty error">{refused}</p>
        ) : rows.length === 0 ? (
          <p className="empty">{loading ? 'loading…' : EMPTY[list]}</p>
        ) : (
          <div className="inbox-items">
            {rows.map((item) => (
              <InboxRow key={`${item.thread} ${item.message ?? ''}`} item={item} state={state} names={names} now={props.now} open={where.thread === item.thread} />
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
    </>
  )
}

/** One item: whether it's unread, what it says, why it's here, and where. Opens its thread, which reads it. */
function InboxRow({ item, state, names, now, open }: { item: InboxItemView; state: State; names: Record<string, string>; now: number; open: boolean }) {
  /** A message's first line, as it reads. */
  const line = (text: string) => firstLine(withNames(text, names))
  // The message an item is, when it was added by itself; a thread is told by its first.
  const shown = item.message === null ? item.first : item.last
  const latest = item.message === null && item.last.id !== item.first.id ? item.last : null
  const id = item.message ?? item.thread
  const unread = item.unread > 0
  const snoozed = snoozedAt(item, now)
  const followed = state.inbox.follows?.[followKey({ thread: item.thread })]
  const go = () => {
    if (item.message === null) return navigate(here({ thread: item.thread }))
    // A message by itself opens its thread at it, and is read by being opened.
    if (unread) void board.markRead(item.message)
    pointAt(item.thread, item.first.channel, item.message)
  }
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
        <span className="inbox-title" {...nativeMenu}>
          <span className="who">{authorName(shown)}</span> {shown.deleted ? 'message removed' : line(shown.text) || (shown.attachments ?? []).map((file) => file.name).join(', ')}
          {latest && !latest.deleted && (
            <span className="latest">
              {' '}
              · {authorName(latest)}: {line(latest.text)}
            </span>
          )}
        </span>
        <span className="inbox-why">
          {item.reasons.join(' · ')}
          {unread && ` · ${item.unread} new`}
          {snoozed && ` · back ${until(item.snoozed!, now)}`}
        </span>
        <span className="inbox-where">#{item.first.channel}</span>
        <Ago iso={item.at} />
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
