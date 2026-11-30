---
"sessionpipe-core": patch
"sessionpipe": patch
---

Reading a SQLite store in WAL mode that its app has closed (Antigravity's `conversation_summaries.db` between runs) no longer creates a `-shm` and an empty `-wal` beside it, and macOS's `sqlite3` now reads it where it refused to. It is opened immutable, first by each way in that takes a URI (`node:sqlite` from Node 22.15, and the `sqlite3` CLI), and read again if the file changes during that read. A store whose `-wal` holds a commit, or that an app has open, is read by its path as before; so is one read by a `node:sqlite` older than 22.15, where no `sqlite3` is installed.
