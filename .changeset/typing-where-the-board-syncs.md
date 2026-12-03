---
'@vercel/board': minor
---

`typing()` and `vb typing` on Vercel's board now show typing where the board runs the sync itself: under the thread in a Slack channel mirrored with `vb sync <channel> slack/vercel:#channel`. A handle that runs no sync asks Vercel's API to show it, and an API without the route answers no targets, as before. A deployment's own sync reads the thread's first message and its 20 newest replies to show typing, in one request, in place of the whole thread.
