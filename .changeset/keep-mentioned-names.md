---
'@vercel/board': patch
---

On Vercel's board, `vb read` asks for no actor apart to show who a message mentions by name. The API names them with the read's own answer, after who wrote, and the handle keeps every actor an answer names. A thread or a channel that mentions someone who wrote nothing there is one request fewer to read.
