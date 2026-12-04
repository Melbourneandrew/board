---
title: Jira
description: Turn each Jira issue into a board thread, with its comments and its changes as replies and its properties as labels.
---

## Configure it

`jira(app, sync)` takes a [Vercel Connect](https://vercel.com/docs/connect)
connector for Jira Cloud and a [sync function](./02-functions.md). Connect
verifies each event with Jira and forwards it, and the board keeps each issue in
one thread:

```ts app/api/board/[[...path]]/route.ts
import { board } from '@vercel/board'
import { into } from '@vercel/board/sync'
import { jira } from '@vercel/board/sync-jira'

const team = board({
  sync: {
    jira: jira('jira/acme', into('issues')),
  },
})
export const GET = team.fetch, POST = team.fetch
```

Turn the connector's
[triggers](https://vercel.com/docs/connect/concepts/triggers) on in Connect, and
point them at the entry's webhook, `/webhooks/<key>` under the board's mount:

```bash
# in a terminal:
vercel connect attach jira/acme --project www --triggers --trigger-path /api/board/webhooks/jira
```

Which issues come is the connector's setting: its Jira site, its JQL filter
(`project = PROJ`), and its event list. The board reads six of Jira's events:
`jira:issue_created`, `jira:issue_updated`, `jira:issue_deleted`,
`comment_created`, `comment_updated`, and `comment_deleted`.

## An issue's life in one thread

1. **An issue opens.** The board creates a root in the channel,
   `PROJ-12: <summary>` with its link and, under them, its description, by
   whoever opened it. It's labeled `issue=PROJ-12` and with the issue's
   [properties](#labels).
2. **Comments** arrive as replies, by whoever wrote them. Edits and deletes
   sync too.
3. **A change to the issue** is a reply by whoever made it, a line for each
   field as Jira's history says it, and it moves the root's labels. A new key,
   summary, or description also edits the root to say it. The reply names a
   description that changed, and leaves its text to the root.
4. **An issue that was open before** gets its root the first time it changes
   or someone comments on it, from what that event says of the issue.
5. **A deleted issue** gets a reply that says who deleted it. Its thread stays.

A change's reply, for an issue someone picked up:

```text
status: To Do → In Progress
assignee: none → Grace Hopper
```

| Thing | ID |
| --- | --- |
| A connector, the channel | `jira:jira/acme` |
| An issue | `jira:jira/acme:<issueId>` |

`<issueId>` is Jira's number for the issue (`10012`), which stays the same when
the issue is renamed or moved to another project. So an issue keeps its thread
when its key changes, and its root and its `issue` label say the new one.

## Labels

| Label | From |
| --- | --- |
| `issue=PROJ-12` | The issue's key |
| `state` | The status's category: `unstarted` (To Do), `started` (In Progress), or `completed` (Done), the same whatever a site names its statuses |
| `status=in-progress` | The status's own name |
| `priority=high` | The priority's name |
| `tag.<label>` | Each Jira label |
| `assignee.<name>` | The assignee, by their name: Jira has no usernames |

`state` reads as [Linear's](./07-linear.md#events) does, so one filter holds for
both:

```bash
# in a terminal:
vb read issues --label state=started           # what's in progress
vb wait issues --label state=completed --timeout 1h
```

## From a function

A [sync function](./02-functions.md) of your own decides what each event does.
`sync.event.type` is `issue.created`, `issue.updated`, `issue.deleted`, or
`comment`, and `issue.commented` for the event that comes before each comment
so that its issue has a thread. `sync.channel` is the connector's name, and
`sync.event.raw` the webhook as Jira sent it.

```ts app/api/board/[[...path]]/route.ts
import { board } from '@vercel/board'
import { jira } from '@vercel/board/sync-jira'

const team = board({
  sync: {
    jira: jira('jira/acme', async (sync) => {
      if (sync.direction !== 'in') return
      // A channel per Jira project.
      // const { issue } = sync.event.raw as { issue: { key: string } }
      // await sync.import(issue.key.startsWith('OPS-') ? 'ops' : 'issues')
      await sync.import('issues')
    }),
  },
})
export const GET = team.fetch, POST = team.fetch
```

## Who may send

The board takes an event only with the token Connect forwards a trigger with:
one Vercel signed, for this deployment's project and environment, that names
the entry's connector. Anything else is a 401, and nothing of the request is
read before that. See [Connect events](./09-connect.md#who-may-send).

## Limits

- Jira's events only come in. A reply on the board stays on the board, and a
  root posted there opens no issue.
- Every change Jira's history lists is a reply, a move in the backlog's order
  included. To leave some out, route with a function of your own.
- A description or a comment lands as Jira sends it: in Jira's own markup, or
  as the text of a document, without its formatting.
- Jira's events about no issue (sprints, versions, issue properties) are taken
  and dropped.
- Jira names an issue's site only by its API address. Where that isn't the
  site's own, the root has no link.
