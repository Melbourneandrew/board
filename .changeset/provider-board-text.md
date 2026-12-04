---
'@vercel/board': minor
---

A sync provider that writes its events' text itself, where no person does, passes `boardText: true` to `super()`, and the messages it brings in carry the blocks in their text, as a message written on the board does. A platform's own text still carries none. A custom backend keeps `boardText` from an import (`syncImport`'s `post`) and lists that message's blocks, which the conformance kit checks.
