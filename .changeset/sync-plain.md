---
'@vercel/board': minor
---

`@vercel/board/sync-plain` syncs Plain: `plain({ secret, apiKey }, into('cases'))` makes each Plain support thread a board thread, with its messages and notes as replies and its status, priority, tier, and labels as labels (`plain.status`, `priority`, `tier`, `tag.*`). `vb sources plain read T-812` reads a thread from Plain without syncing it. Going out, a sync function's `deliver()` writes an internal note, `deliver({ mode: 'draft' })` suggests a reply for the team to send, and `deliver({ mode: 'reply' })` answers the customer. A custom `SyncProvider` can take modes of its own: name them as its second type parameter, and read `mode` on the body `post` gets and on a renderer's input.
