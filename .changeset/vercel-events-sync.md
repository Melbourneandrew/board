---
'@vercel/board': minor
---

`@vercel/board/sync-vercel` brings Vercel's own events in from a deployment of your own: `vercel({ secret }, into('deploys'))` in `board({ sync })` takes a Vercel webhook's deliveries at `/webhooks/<key>`, checks each one's signature, and hands it to your sync function. With `into`, each lands as a message with the event's payload as a block.
