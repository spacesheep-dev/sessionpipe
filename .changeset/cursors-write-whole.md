---
"sessionpipe-core": patch
---

Use `writeWhole()` in `Cursors.write()` so cursor persistence cleans up temporary files on failure and falls back to a direct write on Windows `EPERM`/`EACCES`/`EBUSY` rename errors.
