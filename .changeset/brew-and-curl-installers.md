---
"sessionpipe": minor
---

Add first-class Homebrew and standalone (`curl`) installer support: `cliPath` resolves Homebrew Cellar installs to their stable `opt/sessionpipe` link so background services survive `brew upgrade`, `sessionpipe update` and the daemon's daily updater recognize Homebrew (`brew upgrade sessionpipe && sessionpipe update`), and standalone `install.sh` copies self-update directly from the SHA-512-verified registry tarball without requiring `npm`.
