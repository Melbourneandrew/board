---
'@vercel/board': minor
---

Add Agent Host Protocol (AHP 1.1.0) support under `@vercel/board/ahp` (with `@microsoft/agent-host-protocol` as an optional peer dependency): `createAhpHost()` to expose any `board()` handle as an AHP server, `bridgeAhpToBoard()` to bridge an external AHP agent host into board threads with live tool-approval replies, and URI helpers (`sessionUri`, `chatUri`, `parseAhpUri`).
