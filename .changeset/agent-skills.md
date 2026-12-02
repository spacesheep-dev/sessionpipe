---
"sessionpipe": minor
"sessionpipe-core": minor
"sessionpipe-skills": minor
---

Add cross-harness, cross-device Agent Skills management (`packages/skills`, `sessionpipe skills` CLI subcommands, and remote control channel `hello.skills` + signed `skill` commands).

- **Local canonical library & multi-harness CLI (`sessionpipe skills`)**: manage `~/.agents/skills/<slug>/` and `~/.config/sessionpipe/skills.json` collections across Claude Code, Codex, Gemini CLI, Antigravity, and Cursor (`list`, `inspect`, `add`, `sync`, `adopt`, `link`, `unlink`, `remove`, `collection`, `pack`, `unpack`).
- **Remote control protocol (`CONTROL.md` §2 `skills`, §6 `skill`)**: additive `hello.skills` inventory (no local paths over the wire) and signed `skill` commands (`install`, `link`, `unlink`, `adopt`, `remove`) over `/files/<sha256>`. Bundles containing `scripts/`, executable bits, or non-prompt files require an explicit passkey/device-key `confirm` (`confirm_required`) before touching disk.
