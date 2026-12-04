---
"sessionpipe": patch
---

Recognize official standalone (`install.sh`) and Homebrew launchers in `sessionpipe doctor` and `sessionpipe reinstall`:

- Read standalone (`~/.local/bin/sessionpipe`) and Homebrew (`/opt/homebrew/bin/sessionpipe`) launchers safely on `PATH` (bounded plain-file check, never executed) instead of treating them as unknown files blocking npm.
- Keep healthy standalone and Homebrew installs untouched during `sessionpipe reinstall` while removing leftover global npm copies and dangling links (including when npm is not installed or a newer release is out, with an update note).
- Report deleted or broken standalone and Homebrew installs with their native repair commands (`curl -fsSL https://sessionpipe.org/install.sh | sh` or `brew reinstall <formula>`) rather than suggesting `mv` and `npx`.
- Note leftover npm copies in `install.sh` when replacing an existing npm global symlink.
