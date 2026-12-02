---
'@vercel/board': minor
---

**Breaking:** `vb sync <message> <target>` is gone. On Vercel's board only the project that runs a sync may attach a thread, so there the command was refused for anyone at a terminal: attach one with `sync(id, target)` on the handle or the client, from that project's code, which is unchanged, as is `POST /messages/:id/sync`. After `sync`, one word is a message (`vb sync <message>` says where its thread is synced) and two are a channel and what the board syncs it with; a message with a second word is refused, and says so.
