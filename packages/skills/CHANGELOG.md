# sessionpipe-skills

## 0.23.0

No changes in this release.

## 0.22.1

No changes in this release.

## 0.22.0

### Patch Changes

- 48a27e3: Harden Agent Skills discovery, bundling, git sync, and control-channel installs:
  
  - Detect directory symlink cycles (including case-variant paths via `realpathSync.native`), bound directory visits against diamond-DAG DoS, reject non-regular files behind symlinks (e.g. FIFOs), guard unreadable entries against throwing, and check file/total byte limits before reading files into memory.
  - Fix `UNSAFE_PROBLEM_RE` in `store.ts` to reject oversized (`skill exceeds … bytes total`) and unreadable skills before `installSkillFromDir` and `adoptSkill` write or delete files.
  - Prevent self-symlink data loss on canonical, case-variant, and nested-subdir paths in `linkOnly` overwrites; avoid canonical self-destruction when `skillsDir` equals a harness `skillsDir`; verify `managedCopies` hashes before replacing/unlinking; and use backup-and-restore atomic replacement (`replacePathAtomic`) for writes, `linkOnly`, and `adoptSkill`.
  - Reject reserved/ignored slugs (`node_modules`, `__macosx`, etc.) in `isValidSlug` and prevent slug `synced` from touching `~/.claude/skills/synced`.
  - Guard `listDirNames` and `listClaudeSyncedSlugs` against regular files and `EACCES`, add random temp suffixes with cleanup on `writeSkillsState`, and check canonical-removal permission in `removeSkill` before unlinking harnesses.
  - Fix `splitUstarPath` for multi-segment ustar paths, deduplicate archive paths with Unicode NFC + lowercase, and reject case-variant ignored directory segments (`.GIT`, `NODE_MODULES`, etc.) in `unpackSkillBundle`.
  - Harden `syncGitCollection` against `subpath` prefix-collision traversal, symlink escapes, regular-file `ENOTDIR`, duplicate slugs, unsafe skills, harness conflicts, and ghost collections on failed syncs; fix `deriveCollectionId` for Windows backslashes and trailing `.git/`; and route local git repos and case-insensitive `.GIT/` paths to git sync in `skills add`.

## 0.21.0

### Minor Changes

- b96face: Add cross-harness, cross-device Agent Skills management (`packages/skills`, `sessionpipe skills` CLI subcommands, and remote control channel `hello.skills` + signed `skill` commands).
  
  - **Local canonical library & multi-harness CLI (`sessionpipe skills`)**: manage `~/.agents/skills/<slug>/` and `~/.config/sessionpipe/skills.json` collections across Claude Code, Codex, Gemini CLI, Antigravity, and Cursor (`list`, `inspect`, `add`, `sync`, `adopt`, `link`, `unlink`, `remove`, `collection`, `pack`, `unpack`).
  - **Remote control protocol (`CONTROL.md` §2 `skills`, §6 `skill`)**: additive `hello.skills` inventory (no local paths over the wire) and signed `skill` commands (`install`, `link`, `unlink`, `adopt`, `remove`) over `/files/<sha256>`. Bundles containing `scripts/`, executable bits, or non-prompt files require an explicit passkey/device-key `confirm` (`confirm_required`) before touching disk.
