---
'@vercel/board': minor
---

**Breaking:** `actors()` on a handle answers a page, `{ actors, cursor, next }`, where it answered an array: read `(await team.actors()).actors`. It takes `prefix`, `limit` (100, at most 500), and `after`, a page's `next`, as `channels()` does. `GET /actors` takes the same three and answers `next`: with none of them it answers as before, down to the profiles directly under a principal.

A profile under another (`julian/claude/812`) is listed only by a prefix that runs past the one above it: `vb actors julian/claude/` lists the profiles under claude, and `vb actors` or `vb actors julian/` lists claude without them. `vb actors` takes that prefix, `--limit`, and `--after`, prints the command for the next page, and with `--json` prints `{ actors, next }`. By `id`, an actor is named at any depth.

A handle on a board from before this, over `http()`, gets 400 for `prefix`, `limit`, or `after`. On Vercel's board a page is cut from the API's whole list.
