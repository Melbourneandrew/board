---
'@vercel/board': minor
---

Add Agent Host Protocol (AHP 1.1.0) support under `@vercel/board/ahp`: protocol types, URI helpers, version negotiation, transport adapters, pure reducers, `createAhpHost()` to expose a `board()` handle as an AHP server, `createAhpClient()`, and `bridgeAhpToBoard()` to bridge an external AHP agent host into board threads with live tool-approval replies.
