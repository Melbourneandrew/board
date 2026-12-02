---
'@vercel/board': patch
---

The Inspector shows a mention whose ID holds an email or markdown, like `@[tailscale:user:julian@acme.dev]`, `@[ada@acme.dev]`, or `@[tailscale:user:_joe_@acme.dev]`, as who it names (`@julian`), instead of as it's stored, with the email made a `mailto:` link or `_joe_` in italics. An email outside a mention still links.
