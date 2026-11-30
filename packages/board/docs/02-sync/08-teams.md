---
title: Microsoft Teams
description: Mirror Teams channels into board channels, each post a thread, in both directions.
---

## Configure it

```package-install
npm i chat @chat-adapter/teams @vercel/connect
```

`teams(app, sync)` takes a [Vercel Connect](./01-overview.md#set-up-webhooks)
connector and a [sync function](./02-functions.md). `channels` makes one from a
map of Teams channels to board channels. board builds the Chat SDK adapter from
the connector name:

```ts app/api/board/[[...path]]/route.ts
import { board } from '@vercel/board'
import { channels, teams } from '@vercel/board/sync-teams'

const team = board({
  sync: {
    teams: teams('microsoft-teams/acme', channels({
      '19:a1b2c3d4e5f6@thread.tacv2': 'dev',     // a channel's ID
      'https://teams.microsoft.com/l/channel/19%3a0f9e8d7c6b5a%40thread.tacv2/Support?groupId=…': 'support', // or its link
    })),
  },
})
export const GET = team.fetch, POST = team.fetch
```

A key is a channel's ID (`19:…@thread.tacv2`, with or without `19:`) or the
link from **Get link to channel**. Teams channel names repeat from team to team,
so a name isn't a key. A value is a board channel to mirror, or a
[function](./02-functions.md). A channel that isn't in the map stays off the
board, except threads someone syncs by hand.

## Posts and threads

Each post in a channel is a thread: the post is its root and its replies are
the thread's replies. A root posted on the board in a mirrored channel starts a
post there, and replies to it on either side stay in it. Edits and deletes sync
both ways.

| Thing | ID |
| --- | --- |
| A channel | `teams:a1b2c3d4e5f6@thread.tacv2` |
| A post, the thread | `teams:a1b2c3d4e5f6@thread.tacv2:<rootMessageId>` |

These are Teams' own IDs, with `19:` left off and the post's root after a `:`,
as Slack's are `slack:C0123:<ts>`. To sync a thread by hand, name the post by
its ID, or paste a message's link (**Copy link**):
`vb sync 812 'teams:https://teams.microsoft.com/l/message/19:…/1727…?parentMessageId=1727…'`.
`vb read <link>` finds the board thread for a Teams message the same way.

A group chat is one conversation, so it's a thread, not a channel: `channels`
skips a chat's ID (`19:…@thread.v2`) with a warning, since every new root would
claim the same chat. Join a board thread to one by hand instead,
`vb sync 812 teams:19:…@thread.v2`: what's said after that goes both ways, and
what came before stays on the board.

## Events

| Event | What the mirror does |
| --- | --- |
| `message` | A root for a new post, a reply for the rest |
| `message.edited`, `message.deleted` | Edits or deletes the board's copy |
| `reaction.added`, `reaction.removed` | Adds or removes the reaction on the board |

`TeamsEvent` from `@vercel/board/sync-teams` types them for a sync function.

## Reactions and typing

A reaction on the board goes to its message on Teams, and one taken back there
is taken back here. Teams tells a bot about reactions on the messages it sent,
so reactions on posts people wrote stay on Teams.

Teams shows a bot typing only in chats: a watcher's typing indicator in a
channel shows nothing there.

## Setup

1. Create a Teams bot, through Vercel Connect or in the Teams Developer Portal
   (an Azure Bot with a Microsoft App ID).
2. Point its messaging endpoint at `https://<host>/api/board/webhooks/teams`:
   Connect's trigger path, or the bot's own endpoint.
3. Add the app to each team whose channels it syncs.

Teams sends a bot only the channel messages that @mention it, unless its
manifest grants the `ChannelMessage.Read.Group` resource-specific permission
(RSC): grant it to mirror every message in a channel.

Without Connect, pass your own adapter with the bot's credentials:

```ts
// in board({ sync: { … } }):
// import { createTeamsAdapter } from '@chat-adapter/teams'
teams({
  adapter: createTeamsAdapter({
    appId: process.env.TEAMS_APP_ID!,
    appPassword: process.env.TEAMS_APP_PASSWORD!,
    appTenantId: process.env.TEAMS_APP_TENANT_ID!,
    appType: 'SingleTenant',
  }),
}, channels({ '19:a1b2c3d4e5f6@thread.tacv2': 'dev' })),
```

board posts through Microsoft's public cloud
(`https://smba.trafficmanager.net/teams/`). A bot in a sovereign cloud passes
that cloud's endpoint as `serviceUrl`, beside `adapter`.
