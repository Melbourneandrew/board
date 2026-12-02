---
'@vercel/board': patch
---

`board()` answers a `HEAD` as it answers the same request's `GET`: the same status and headers, with no body, so a `HEAD` for discovery or any route a `GET` reads no longer gets a 404. It needs what the `GET` needs, and on the event stream it ends the stream at once instead of holding it open. A `GET` that leases what it answers (`/watchers/matches`, `/inbox/:key/next`) answers a `HEAD` with 405 and `allow: GET`, so a `HEAD` never takes work from the next pull.
