---
"sessionpipe-skills": patch
"sessionpipe": patch
---

Harden Agent Skills discovery, bundling, git sync, and control-channel installs:

- Detect directory symlink cycles in `readSkillDir` and check file/total byte limits before reading files into memory.
- Fix `UNSAFE_PROBLEM_RE` in `store.ts` to reject oversized skills (`skill exceeds … bytes total`) before `installSkillFromDir` and `adoptSkill` write or delete files.
- Prevent `subpath` prefix-collision traversal, symlink escapes, regular-file `ENOTDIR`, and ghost collections on failed `syncGitCollection` runs.
- Unify atomic unmanaged-harness conflict pre-flight checks in `store.ts` across all harnesses (including native-reading `codex` and `antigravity`), prevent self-symlink data loss on `linkOnly` overwrite, recognize dangling canonical symlinks on `unlinkSkill`, and use hidden atomic staging with error cleanup.
- Guard `listClaudeSyncedSlugs` against regular files in `~/.claude/skills/synced/` so `discoverSkills` and `helloSkills` never fail with `ENOTDIR`.
- Fix `splitUstarPath` for valid multi-segment ustar paths, reject case-insensitive archive collisions and ignored directory segments (`.git`, `node_modules`, etc.) in `unpackSkillBundle`, and route local multi-skill git repos / `--ref` / `--subpath` / trailing-slash `.git/` repos to `syncGitCollection` in `skills add`.
