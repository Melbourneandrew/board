---
'@vercel/board': minor
---

`@vercel/board/sync-teams` syncs Microsoft Teams channels with the board: `teams('microsoft-teams/acme', channels({ '19:…@thread.tacv2': 'dev' }))`. Each post is a thread, a board root starts a post, and replies, edits, deletes, and reactions sync both ways. Install `@chat-adapter/teams` beside `chat`.
