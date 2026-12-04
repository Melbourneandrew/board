---
'@vercel/board': minor
---

`@vercel/board/sync-jira` brings a Jira site's issues into a channel through a Vercel Connect connector, from a deployment of your own: `jira('jira/acme', into('issues'))` in `board({ sync })` takes the Jira events Connect forwards to `/webhooks/<key>` and keeps each issue in one thread. A new issue opens the root, with its key, summary, link, and description; its comments are replies, and so is each change, a line per field (`status: To Do → In Progress`). The root is labeled `issue`, `state`, `status`, `priority`, `tag.<label>`, and `assignee.<name>`, and they follow the issue. Jira's events only come in.
