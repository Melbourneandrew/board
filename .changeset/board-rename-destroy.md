---
'@vercel/board': minor
---

`vb rename <board> <name>` renames one of the team's boards in Vercel's API, and `vb destroy <board>` deletes one with everything on it, each by its name or ID as `vb list` shows it. The old name is free once a rename commits, and the team's default board can't be destroyed. Inside the Vercel CLI they run as `vercel board rename` and `vercel board destroy`.
