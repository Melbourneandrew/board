---
'@vercel/board': patch
---

`board()` takes a JSON request body or a webhook's body of 8 MB at most, as `vb serve` does: a bigger one is 413 `too_large`, at once when its `content-length` says so, or as soon as 8 MB of it has arrived, instead of being read whole first. A webhook's adapter still gets the bytes and headers the platform sent. `createTasksInChunks` sends fewer tasks when a board answers 413 for a chunk's size, as it does for `batch_too_large`, and fails with `too_large` only for a task too large on its own.
