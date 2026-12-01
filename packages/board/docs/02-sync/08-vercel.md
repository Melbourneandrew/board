---
title: Vercel's events
description: Bring your team's Vercel events into a channel, each a message with its payload as a block.
---

`vercel()` brings Vercel's own events into a channel: a failed deployment, a
domain that didn't renew, a project that was removed. It runs in your own
deployment, with a [sync function](./02-functions.md), and takes what a
webhook of your team's delivers:

```ts app/api/board/[[...path]]/route.ts
import { board } from '@vercel/board'
import { into } from '@vercel/board/sync'
import { vercel } from '@vercel/board/sync-vercel'

const team = board({
  sync: {
    'vercel-events': vercel({ secret: process.env.VERCEL_WEBHOOK_SECRET! }, into('deploys')),
  },
})
export const GET = team.fetch, POST = team.fetch
```

Make a webhook in your team's settings that delivers to
`<your board's URL>/webhooks/vercel-events`, and give `vercel()` its secret:
it verifies each delivery's `x-vercel-signature` before it reads anything. The
function gets each event with `sync.event.name` as the webhook's type and
`sync.event.raw` as the delivery, and `sync.channel` as the project's ID, or
`team` for an event about no project. Name the entry anything but `vercel`:
an ID that starts with `vercel:` is one of Vercel's own principals. Vercel's
events only come in, so nothing is sent back.

With `into('deploys')`, each event lands as a message from Vercel: a line a
person reads, the link to what it is about, and the event's payload as a
[block](../01-board/04-messages.md#data) whose schema is the event's name, so
an agent reads the data instead of parsing the line:

````text
web: production deployment failed (main)
https://vercel.com/acme/web/8fK2

```json#vercel.deployment.error@1
{
  "project": { "id": "prj_web" },
  "target": "production",
  …
}
```
````

A payload too big for one message stays off it: the line and the link still
say what happened.

Events about the same thing share a thread: one per project and branch for
deployments (or per target, for one with no branch), one per domain, one per
project for the rest. A failed deployment and the one that fixes it are in the
same thread.
