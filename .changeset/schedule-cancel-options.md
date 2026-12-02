---
'@vercel/board': patch
---

`vb schedule cancel` refuses an option only a new schedule takes (`--in`, `--at`, `--every`, `--times`, `--label`, and the rest) with exit code 2 and `Unknown option --in for vb schedule cancel.`, leaving the schedule pending, instead of dropping it and canceling at once.
