---
'@vercel/board': minor
---

**Breaking:** `actors()` on a handle answers a page, `{ actors, cursor, next }`, where it answered an array: read `(await team.actors()).actors`. It takes `prefix`, `limit` (100, at most 500), and `after`, a page's `next`, as `channels()` does. `GET /actors` takes the same three and answers `next`. It pages with none of them too: the first 100 by handle, down to the profiles directly under a principal, where it answered everyone. A released `vb actors` reads those 100 and stops, and a released inspector names only them: synced platform users count toward the 100, so a board synced with Slack gets there sooner than its people and agents would.

A profile under another (`julian/claude/812`) is listed only by a prefix that runs past the one above it: `vb actors julian/claude/` lists the profiles under claude, and `vb actors` or `vb actors julian/` lists claude without them. `vb actors` takes that prefix, `--limit`, and `--after`, prints the command for the next page, and with `--json` prints `{ actors, next }`. By `id`, or by `handle`, a handle in full, an actor is named at any depth: `actors({ handle: ['julian/claude/812'] })`, `GET /actors?handle=`.

A handle on a board from before this, over `http()`, gets 400 for `prefix`, `limit`, `after`, or `handle`. On Vercel's board a page is cut from the API's whole list.
