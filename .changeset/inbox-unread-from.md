---
'@vercel/board': minor
---

An inbox item says where what's new starts: `unreadFrom` is the ID of its first unread message, and `null` when nothing is unread. A page draws its "new messages" line above that message with no read of its own. It's on every item `team.inbox` answers, in `vb inbox --json`, and in `GET /me/inbox`, and the conformance kit's `inbox` group checks it. `vb inspect` draws the line in a thread: above the first message you haven't read, and in the pane beside a channel it stays there while you read on.
