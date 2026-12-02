# sessionpipe-skills

Cross-harness Agent Skills manager for `sessionpipe` and `sessionpipe-gui`. Zero runtime dependencies.

- **Canonical library:** `~/.agents/skills/<slug>/` (clean Agent Skills folders only)
- **State & collections:** `~/.config/sessionpipe/skills.json`
- **Supported harnesses:** Claude Code (`~/.claude/skills`), Codex (`~/.codex/skills`), Gemini CLI (`~/.gemini/skills`), Antigravity (`~/.gemini/antigravity-cli/skills`), Cursor (`~/.cursor/skills`)
- **Safe bundles:** Pure-TypeScript POSIX ustar `.tar.gz` packer/unpacker with deterministic SHA-256 content hashes, path-traversal protection, and symlink-escape rejection
- **Collections & Git sync:** Group skills into named collections and import/sync directly from Git repositories (e.g. `owner/repo`)

## CLI

```bash
sessionpipe skills list
sessionpipe skills inspect <slug>
sessionpipe skills adopt <slug> [--from claude-code]
sessionpipe skills add ./my-skill [--link]
sessionpipe skills add owner/skills-repo [--ref main] [--subpath skills]
sessionpipe skills link <slug> --harness claude-code,codex,cursor
sessionpipe skills collections sync
```
