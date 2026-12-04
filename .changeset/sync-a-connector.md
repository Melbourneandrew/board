---
'@vercel/board': minor
---

`vb sync <channel> <connector> --raw` has the board sync a channel with the events of a Vercel Connect connector, with no deployment of yours: `vb sync issues jira/acme --raw`. Each event lands as a message by the connector, its text the event's type, with the event attached as `event.json`. Without `--raw`, the board refuses a service it has no default for, and the error gives the command with it. From code it is `createSync({ channel, source: 'connect', connect: { connector, raw } })`, and a sync's view carries `connect`.
