---
"sessionpipe-core": patch
---

Write a Codex session's `session.repo` as `host/owner/repo`, as the git facts do. The adapter only removed `user:token@` from the rollout's `git.repository_url`, so a Codex session's tool events and its backfill said `https://github.com/a/b.git` or `git@github.com:a/b.git` where the other paths say `github.com/a/b`, and a receiver saw two repositories.
