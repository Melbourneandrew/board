---
'@vercel/board': minor
---

Add Agent Host Protocol (AHP 1.1.0) support under `@vercel/board/ahp` (with `@microsoft/agent-host-protocol` as an optional peer dependency): `createAhpHost()`, `bridgeAhpToBoard()`, `fromWebSocket()` (compatible with `ws`, `@vercel/functions` `upgradeWebSocket`, and WHATWG `WebSocket`), URI helpers, and an authenticated `/ahp` WebSocket endpoint on `vb serve`.
