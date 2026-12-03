---
'@vercel/board': minor
---

On Vercel's board, `vb read <channel> --text` of 3 or more characters searches every message of the channel through the API's search, a reply under newer ones included, and `vb read --text` with no channel searches every channel you read. `board.threads({ text })` does the same, with one `label` at most: each thread comes once, by its newest match, the page has no `scanned`, and its `older` goes on with the search. Text under 3 characters, and a team whose API answers its search 404, read one page of the channel's threads as before and say how many as `scanned`. `--text` with `--after`, `--re`, a subtree, or more than one `--label` is still 501 `not_supported`. A read prints the `--before` that goes on whenever the search has more, on a page short of `--limit` too, and ends with the `wait` that goes on from it, since a read by text takes no `--after` there.
