# sessionpipe

**An open protocol, and a client, for what your coding agents are doing.** One
install hooks Claude Code, Codex, Gemini CLI, Antigravity, Devin, Grok Build (Terminal UI & Agents Window / formerly Cursor), Autopilot, Copilot CLI and OpenCode (Droid and Kiro are next); every event is filtered to a privacy tier you
choose per destination; secrets are removed on your machine before anything leaves
it; it goes to your server, to a file, or nowhere at all.

```sh
# Install via Homebrew, curl (no Node needed), or npx:
brew install spacesheep-dev/tap/sessionpipe
curl -fsSL https://sessionpipe.org/install.sh | sh

sessionpipe install            # writes the hooks, backfills 30 days locally (or `npx sessionpipe install`)
sessionpipe tail --tier 1      # watch events, no server needed
sessionpipe sink add https://your-receiver.example --tier 1 --token <t>
sessionpipe doctor             # what is wired, hook timing, sink state
sessionpipe uninstall          # removes its own entries, nothing else
```

`connect` and `install` refuse to replace a newer global package or hook launcher
with an older build, including a newer prerelease (`0.9.0-devin.1` is newer than
`0.7.0`). The refusal prints both versions and exits before installing or writing
hooks. Use the installed newer CLI, or explicitly pass `--allow-downgrade` to
replace it. Already-published older CLIs do not gain this guard retroactively.

`--machine NAME` sets the initial name. On later runs, setup keeps the configured
name and says when it ignores a different `--machine`, so a copied setup command
cannot separate sessions from their daemon or reset the identity used for backoff.
`--machine NAME --rename-machine` explicitly renames it, the paired daemon included:
control.json takes the name and the daemon says it in its next hello. A receiver keys
machines by their id, so the pairing holds and its two cards become one.

| Tier | What leaves |
|-----:|-------------|
| 0 | session state and timing, folder, repo, branch, model, title, the *kind* of attention needed |
| 1 | + tool names, durations, ok/error, file paths, the attention message |
| 2 | + your prompts and the assistant's text, redacted |
| 3 | + tool input and output |

A tool call is two events (`tool.started`, `tool.ended`), and a workflow that runs a few
hundred subagents fires thousands a minute. So a receiver is sent a subagent's finished
tool calls (`tool.ended`) at most one per session per minute, plus the one that answers a
subagent's permission prompt, the main thread's tool events as they happen, and at most
one request a second from this machine with everything that piled up in it. `--tools` on
`sink add` picks the first: `all` sends every tool event (the default), `main` is what a
receiver that meters requests asks for in its well-known file and is used where it does,
`beat` thins the main thread's tool events the same way. The local outbox keeps every event whichever you
pick; turns, prompts, attention and subagents are never thinned. `replay --tools all`
sends every tool event once, for a receiver rebuilt from the outbox, and `replay` says
how many it thinned.

No telemetry. Secrets never leave (`secrets@1` runs above tier 0, always). Your
server or none. Pre-release: the reference receiver is still being built; see the
[roadmap](https://github.com/spacesheep-dev/sessionpipe/blob/main/ROADMAP.md).

## Control: messages to your sessions (M6: Claude Code, Codex, Antigravity)

A receiver that lists `control` can carry a message from your phone to a session on
this machine. It is signed on your device and **checked here**, against a key you
enroll at this terminal; the receiver can queue a message but can never forge one
([spec](https://sessionpipe.org/protocol/control/)).

```sh
sessionpipe control pair spacesheep.dev   # one link: approve with your passkey; installs the daemon (this folder by default)
sessionpipe control folders add ~/work/api   # let messages reach sessions in another folder too (no new pairing)
sessionpipe control folders [remove <dir>]   # the list, or stop allowing a folder
sessionpipe control status          # who it hears, what it holds, what it can do (JSON when piped)
sessionpipe control keys [remove <id>]
sessionpipe control off             # tell the receiver, forget its token and keys
```

Pairing keeps the daemon running without a terminal: a launchd agent on macOS, a systemd
user unit on Linux, and on Windows a scheduled task at your logon
(`\sessionpipe\org.sessionpipe.control` in Task Scheduler). None of them needs root or an
administrator. The Windows task opens no window: it runs Node under `conhost.exe
--headless`, on a small launcher
(`%LOCALAPPDATA%\sessionpipe\service\org.sessionpipe.control.cjs`) that gives the daemon
the PATH of the shell that paired, appends its output to `daemon.log`, and starts it again
when it exits for an update or fails. `control off` removes it.

Pairing through `npx` first installs that version globally and runs pairing from
that persistent copy. On Homebrew, the daemon uses a matching stable Node link
so a Node upgrade does not leave it pointing at a removed Cellar version.

Services paired with older versions are **not** repaired by `install` or `update`.
After upgrading, run `sessionpipe control pair <receiver>` again (without
`--no-service`) to rewrite the service with persistent paths. On Linux, restart an
already-running daemon afterward with `systemctl --user restart sessionpipe-control.service`;
macOS pairing reloads the LaunchAgent.

A new session started from the receiver may bring files (screenshots, PDFs: up to 10,
50 MiB together), whichever harness it is for. The daemon downloads each one, checks
it against the hash you signed, saves it under `<folder>/.sessionpipe/files/<session>/`
(a folder that git-ignores itself) and tells the session where they are. If any file
is missing or doesn't match, the session doesn't start.

One daemon per computer holds one long-poll per receiver and delivers each message the
cheapest way the session allows: to `sessionpipe wait` parked in the session's
background (in place, ~60 ms, no network), at the session's next Stop if it is mid-turn,
through its channel if it has one (below), into the live session's own inbox if it is
idle (every Claude Code session on macOS and Linux has one, the Claude app's included;
the session reads such a message as a teammate's request, so it won't change its
settings or CLAUDE.md for it), through the Agent SDK for a session it started (if the
SDK is installed), or as a headless `claude -p --resume` (a `--fork-session` copy when a
live process holds it and nothing else reaches it). A session stays reachable in place
with zero idle turns by running, as a background command with the longest timeout it can
(Claude Code: raise `BASH_MAX_TIMEOUT_MS`, else a background command is stopped after 2
hours at most):

```sh
sessionpipe wait            # Claude Code: the session id comes from CLAUDE_CODE_SESSION_ID
```

Or let Claude Code keep the waiter for you, the way its Telegram plugin reaches a
session: `sessionpipe channel` is a Claude Code channel (an MCP server that pushes
messages in). It parks for its session the whole time the session runs, and each message
sent while the session is idle arrives in the session's own thread, in the terminal and
in the Claude app, as a message from `sessionpipe`, in the session's own permission
mode, and the session reads it as your own words. Channels are a research preview: a
channel that isn't on Anthropic's allowlist loads only with
`--dangerously-load-development-channels`, which asks once at startup, and a session the
Claude app starts through `claude remote-control` can't be given one yet.

```sh
claude mcp add --scope user sessionpipe -- sessionpipe channel
claude --dangerously-load-development-channels server:sessionpipe
```

The waiter and next-Stop modes work in any Claude Code session that runs your hooks,
the Claude desktop app's included, and need nothing else. The Agent SDK, resume and fork
modes run the `claude` command, which has its own login (`claude auth login`); the
desktop app doesn't share its login with that command.

Permission prompts can be answered from the receiver too: while the terminal shows
its prompt, the PermissionRequest hook waits for your signed answer, and whichever
comes first wins. Nothing is ever auto-allowed. Safe mode (the default) runs headless
turns with `--permission-mode dontAsk`, so nothing that needs approval runs while
you're away. Auto mode runs them with `--permission-mode auto`; where Claude Code's
settings turn auto mode off (`permissions.disableAutoMode`), Claude Code runs them in
its default mode instead, which refuses whatever needs approval. Inherit mode
(`sessionpipe control mode inherit`, chosen only at the machine) passes no permission
flag, so each turn starts in the mode Claude Code picks by itself there, its
settings' `permissions.defaultMode`: messaged sessions run the way your own do,
`bypassPermissions` included if that is what you set.

Codex and Antigravity sessions are reached headlessly too, when `codex` or `agy` is
installed (the daemon looks on PATH, beside its own Node, in `~/.local/bin`, or where
`SESSIONPIPE_CODEX` / `SESSIONPIPE_AGY` point). A new session is
`codex exec --json -C <folder>` or `agy -p … --output-format stream-json`; the next
message is `codex exec resume <thread>` or `agy --conversation <id>`. Safe mode runs
Codex in its `workspace-write` sandbox and agy with no permission flag (it denies, and
the reply lists, what it wasn't allowed to do); auto mode passes `--approve-for-me` /
`--mode accept-edits`; inherit mode passes no flag, so Codex follows the
`approval_policy` and `sandbox_mode` in your `config.toml`. The bypass flags are never
passed. Both CLIs pick a new
session's id themselves, so the daemon keeps the one your start named: it records the
pair in `~/.local/state/sessionpipe/control/aliases.json`, and your receiver keeps
seeing one session under one id. A message to a Codex session someone has open (its
rollout written in the last 90 seconds) is acked `unsupported` rather than resumed beside them.
Before a Codex run the daemon checks `codex login status` (or `CODEX_API_KEY`) and says
`codex login --device-auth` if it isn't signed in.

Any other agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com)
is reached the same way: Gemini CLI, OpenCode, goose, Copilot CLI, Cursor, Droid, Devin,
Kilo, Qwen Code, Cline and the rest of the ACP registry, and fx (Vercel Labs), which the
registry doesn't list yet ([the list, with each one's
launch line](../../spec/ADAPTERS.md#agents-driven-through-acp-control-only)). The daemon
runs the agent's own CLI (`gemini --acp`, `opencode acp`, …) when it is installed, on
PATH or where `SESSIONPIPE_ACP_<HARNESS>` points (`SESSIONPIPE_ACP_GEMINI_CLI`), and
never downloads one. It is the agent's client: a start opens a session in your folder,
the reply streams back as the agent writes it, and the process stays up so the next
message lands in it with no cold start (`api` mode); `cancel` works there too. An agent
idle for ten minutes is closed, and a later message reopens the session where the agent
supports `session/load`. Safe mode answers every permission the agent asks with a
refusal, listed in the reply; auto mode allows. An agent that never asks (OpenCode, by
its own settings) runs its tools as it would at your terminal. fx is the exception that
is told: on a safe machine it runs in its own `ask` mode for that run, so its edits and
commands come to the daemon to be refused, and on an auto machine in its `auto` mode. Signing in is yours to do
at the terminal: an agent that wants it says so in the reply.

## The pool: several Claude accounts, one session that keeps going

Claude Code can't change account mid-session, but its requests can. `sessionpipe pool`
keeps several Claude accounts behind one loopback listener the control daemon runs on
this machine; Claude Code is pointed at it through the `env` block of its
`settings.json` (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, and the one flag that
keeps its first-party features on). Each request goes to the first account in your order
that has room, a session stays on its account while that account has room, and when the
account's 5-hour or weekly window is used up the next request simply goes to the next
account: the session notices nothing. The numbers each account reports arrive as
`limits.observed` with `account_id`, so a receiver's usage page shows every account
([spec](../../spec/CONTROL.md#pool), [what it reads](../../spec/ADAPTERS.md),
[privacy](../../spec/PRIVACY.md)).

```sh
sessionpipe pool add --import        # copy every Claude Code login on this machine into the pool
sessionpipe pool login               # sign in again to every account that needs it, or to a new one: a URL each, the code pasted back
sessionpipe pool add --login         # the same in two steps, for where no terminal is at hand: a URL, then the code to --code -
sessionpipe pool on                  # write the env block; installs the daemon's service if it isn't there
sessionpipe pool                     # the accounts in order, each with its room left and reset times
sessionpipe pool order <id|email>…   # the complete order; enable | disable | remove | refresh too
sessionpipe pool off                 # remove exactly what `on` wrote; the accounts stay
```

Nothing here happens until you run `pool add` or `pool on` yourself: `install` and
`connect` never touch the pool. The credentials you add live in sessionpipe's own secrets
store (the keychain where there is one), are sent only to the vendor's own endpoints for
your own requests, and never appear on an event, in an ack or on the terminal. The
vendor is called (requests forwarded, idle usage read every five minutes) only while the
pool is on; `pool add --login` and `pool refresh` at the terminal are the exceptions,
because you asked. Whether pooling is allowed by each account's plan is yours to check;
sessionpipe doesn't change any limit.

New Claude Code sessions use the pool from the moment `pool on` returns; sessions
already running pick it up at their next start, since Claude Code reads
`settings.json`'s `env` when it starts. While the pool is on, every Claude Code request
on the machine depends on the daemon: if it isn't running, Claude Code gets "connection
refused", and `sessionpipe pool` says so (`sessionpipe control run` in a terminal, or the
service `pool on` installs). The daemon runs for the pool alone, with no receiver
paired; `control off` keeps the service while the pool is on. While the daemon runs,
every `sessionpipe pool` command goes to it over the local socket, since it holds the
listener, the session pins and the credentials; with no daemon the command runs here and
the daemon reads the result when it starts. From a receiver, the same actions arrive as
a signed `pool` command; turning it on or off, removing or reordering accounts, and
finishing a sign-in need a fresh confirm with your passkey or device key, never a day
grant alone. `sessionpipe uninstall` runs `pool off` first.

### Agents that ask agents

A session can hand a task to another agent on this machine and get the answer back:
`sessionpipe ask codex "review the diff on this branch"` runs Codex headlessly, waits,
and prints its reply on stdout (the child's id and progress on stderr), so Claude Code
can use Codex for a review, Codex can ask Gemini, and any harness with a shell can use
any other. The request never leaves the machine: it goes over the daemon's local socket
(the one `wait` uses), the daemon runs the agent in an allowed folder at `safe` (or
`read`; never wider than the machine's mode), caps it as it caps a start, and stops a
chain at two deep. Both
sessions' events say what happened (`delegation.started` / `delegation.ended` on the
asker, `delegated_by` on the answerer). A receiver can do the same from outside with
`reply_to` on a `start` or a `prompt`: the answer comes back into that session as a
message. `sessionpipe ask on` turns it on, with or without a receiver; `sessionpipe ask
setup` tells Claude Code and Codex the command exists, in their own instruction files,
since hooks never inject anything.

```sh
sessionpipe ask on                                        # once; the daemon runs as a service
sessionpipe ask codex "review the diff on this branch"    # from inside any session; the answer is stdout
sessionpipe ask status                                    # on or off, the daemon, the agents it can ask
```

## Updates

One command leaves the whole computer current:

```sh
sessionpipe update
```

When it ends well, the copy you type, the copy the background service runs and the
hooks are one version, the newest; the service is running it and has heard from its
receivers; and the last line says so. It does four things, in order:

1. Reads npm's `latest` and installs it into the prefix this copy came from
   (`npm install --global --ignore-scripts sessionpipe@<version>`).
2. Writes the hooks again from this copy.
3. Puts the background service on this copy, the same one you type, so the two cannot
   drift apart. How depends on who runs it:
   - **launchd, systemd or Task Scheduler has it, and it runs another copy or doesn't
     answer.** It is
     replaced. It keeps the environment its service file gave it (its PATH, a
     `SESSIONPIPE_CLAUDE` you added by hand); only the program changes.
   - **Its service file is there and nothing runs** (a start that failed). It is put back.
   - **It runs this copy already.** It restarts itself.
   - **You run it yourself** (`control pair --no-service`, tmux, a container, WSL without
     systemd). It is asked over its socket to restart itself. No service is installed
     that you didn't ask for.
4. Looks: the service answers with the new version and has heard from each receiver
   since it started. A long-poll's first answer can take half a minute, so this waits
   up to 40 seconds and says which receiver it waits for.

When it can't get there it stops with one line that says what is wrong and one that
says what to type next (into a pipe: one line, with `Next: <command>` at its end):

| What stood in the way | What it says to run |
|---|---|
| npm can't be reached | `sessionpipe update`, later. What needs no download is still done: the hooks and the service are put on this copy. Nothing is ever moved back to an older release |
| npm can't write the prefix (installed with sudo) | `sudo npm install -g --prefix <prefix> sessionpipe@<version> && sessionpipe update`. On Windows there is no sudo: `sessionpipe update`, from a terminal opened as administrator |
| This copy isn't an npm install (a git checkout, a dev build) | `npx sessionpipe@latest update` |
| The hooks couldn't be written | `sessionpipe install` |
| Nothing runs the service and there is no service file for it: you run it yourself, or nothing manages services here (a container) | `sessionpipe control run` |
| You run the service yourself and it didn't restart | `sessionpipe control run`, after stopping it where it runs |
| launchd, systemd or Task Scheduler refused the new service. The one that was there before is put back and started again | `sessionpipe update` when a service answers again; `sessionpipe control run` when nothing answers |
| The service was started and doesn't answer, or answers as another version | `sessionpipe doctor` |

A receiver that hasn't answered the service is not a failed update. The last line still
says this computer is up to date; it names the receiver and what the service last heard
of it, is printed in yellow under `!`, and the exit code is 0. `sessionpipe doctor`
looks again.

A restart never cuts short what the service itself holds: a turn it runs for you, a
message in hand, a permission prompt it holds for your answer. It is given 25 seconds;
past that the command says the service restarts by itself when that is done, and there
is nothing more to type. Just before it is replaced the service is asked to stop taking
messages, in the same step in which it is found to hold nothing. A session you are
working in yourself is not waited for: the service remembers across the restart that
it is mid-turn, so a message to it still waits for its Stop.

A service from before 0.15 has neither habit. It forgets who is mid-turn when it stops,
and it restarts itself only once no session on the computer is mid-turn, which on a busy
computer never comes. So where a service manager has it, `update` replaces it at once,
after writing down for the new one who is mid-turn. One that someone runs by hand can
only restart itself, by its older rule: `update` says so, and that nothing more is to
be typed.

Exit codes:

- `0`: everything is current. Also when a receiver hasn't answered (the yellow last
  line), and when `SESSIONPIPE_NO_UPDATE_CHECK` is set (nothing was changed).
- `3`: the service restarts by itself later, because it is busy with something of its
  own, or is an older release run by hand that waits for a session to end its turn.
  Nothing to type.
- `1`: it stopped, with what is wrong and the one command to run next.
- `2`: a wrong argument.

Run from `npx`, it installs the persistent copy first and hands over, as `install` does.

`SESSIONPIPE_NO_UPDATE_CHECK=1 sessionpipe update` changes nothing. It says in one line
that updating is off because that variable is set, and how to run it once without it:
`env -u SESSIONPIPE_NO_UPDATE_CHECK sessionpipe update`.

A sessionpipe that keeps its files somewhere other than this computer's usual place
(`SESSIONPIPE_STATE`, `SESSIONPIPE_CONFIG`, `XDG_*` or `HOME` point elsewhere: a test, a
throwaway world, a profile of your own) leaves the usual background service alone, and
says so. Run `sessionpipe control run` for that one, or give it a service of its own
with `SESSIONPIPE_SERVICE_LABEL=org.sessionpipe.<name>`.

### The daily update

The background service does the same by itself. About a minute after it starts, and then
once a day (the last check is kept in `~/.local/state/sessionpipe/control/update.json`,
so a restart or a machine that sleeps doesn't ask more often), it reads npm's `latest`.
When that is newer it waits until it holds nothing, stops taking new messages (the
receiver holds them meanwhile), installs the release into its own copy and into the
`sessionpipe` on its PATH when that is another install (the copy you type), writes the
hooks again, and restarts onto the new code. npm is only run on a folder that has
`dist/cli.js` and a package.json that says it is sessionpipe: a script that merely has
the name is left alone. `sessionpipe doctor` shows a split it could not close, and
`sessionpipe update` closes it.

How it restarts depends on how it runs:

- **launchd (macOS) or systemd (Linux)**, as `control pair` / `connect` set it up: the
  daemon exits with code 75 and the service starts it again. Every service file
  sessionpipe has written restarts on a non-zero exit, so older installs need nothing.
- **Task Scheduler (Windows)**: the daemon exits with code 75 and the task's launcher
  starts it again at once, as it does 5 seconds after a failure.
- **Anything else** (a terminal, tmux, a container that starts `sessionpipe control run`
  itself): the old process stays as the new daemon's parent, with the same environment
  and output, and restarts it the same way after each later update. Whatever waits on
  the daemon (a shell, a container's init) keeps waiting.

One daemon runs per machine: a second `sessionpipe control run` finds the first one
answering on the local socket, says so, and exits 0.

Only a global npm install that this user can write updates itself; a copy in the npx
cache, a git checkout or a dev build is left alone. `sessionpipe doctor` says whether it's
on, when it last checked and what it found; the daemon's log
(`~/.local/state/sessionpipe/control/daemon.log` under launchd,
`journalctl --user -u sessionpipe-control.service` under systemd,
`%LOCALAPPDATA%\sessionpipe\control\daemon.log` on Windows) has one line per check
and per update.

```sh
sessionpipe update off      # the service stops checking ("update_check": false in config.json)
sessionpipe update on
```

`SESSIONPIPE_NO_UPDATE_CHECK=1` turns the daily update off too, but only where the
service can see it: a service that launchd, systemd or Task Scheduler starts doesn't
inherit your shell's variables,
while `sessionpipe update off` reaches it (it re-reads the config every ten minutes).
Set in your shell, it makes `sessionpipe update` there change nothing (above).
The registry asked is npm's own, or the one `npm_config_registry` names.

## Repair: `sessionpipe reinstall`

One command for when the install itself is what is wrong: several copies on one
computer, several versions that collide, an install that was cut off half-way, a copy
whose link is gone, hooks or a service that still name a copy that is gone.

```sh
sessionpipe reinstall
npx -y sessionpipe@latest reinstall     # when `sessionpipe` itself no longer runs
```

Whatever it finds, it leaves one clean copy of the newest release, in use everywhere,
and removes the rest. Pairings, settings, keys and everything waiting to be sent are
never touched. It does the whole job in the process you started, whichever copy that
is, so the `npx` line works when nothing else does. It runs on macOS and Linux; on
Windows it changes nothing and names `sessionpipe update`.

It first shows what it found (every copy, its version, what uses it: you, the background
service, the hooks, nothing) and what it will do, a row an action, and asks once. Enter
goes ahead: the command was typed to do this, and npm can put back anything it removes.
`--dry-run` only looks; `--yes` doesn't ask; in a pipe without `--yes` it does nothing
and says so. To look, it reads: it runs no file it finds, but the one copy you type
(`--version`), where that is a published copy and not the one already running.

The one copy lives where the copy lives that typing `sessionpipe` starts. That folder is
never chosen by who may write it, and a second copy is never put beside one that can't
be written. One whole copy of the newest release that is what you type is "nothing to
repair", wherever it lives. Then, in this order:

1. The newest release is fetched from npm, installed beside the copy that is there, and
   seen to run. Until then nothing is touched: a download or an install that fails, or a
   run that is cut off, leaves this computer as it was.
2. The two change places, by two renames.
3. The hooks are written again from it, and the background service is moved onto it by
   `update`'s rules: its environment kept, what it holds itself waited for, who is
   mid-turn carried over. A daemon someone started by hand that holds the socket a
   service needs is stopped once it holds nothing.
4. It checks that the copy runs through its own link and that typing `sessionpipe`
   starts it. Only then is anything else removed:
5. every other copy, with its own link; the copy the command runs from last.
6. It checks that nothing here names a copy that was removed.

What it removes is only what is provably a published sessionpipe: a real folder, never a
link, named `node_modules/sessionpipe`, in the global folder of a Node this computer has
(a `lib/node_modules` anywhere else is a project's) or in an entry of npm's npx cache,
holding nothing a published package doesn't, with a package.json that says it is
sessionpipe; a folder npm left behind from an install that was cut off
(`.sessionpipe-XXXXXXXX`); and the link npm made for it. It deletes these itself, the
folder and its own link: npm is not asked to uninstall, since npm takes whatever sits at
a prefix's command path. A git checkout, a build, a folder someone linked, a project's
own dependency and a file that only has the name are left alone and named, with the
reason. A folder is one folder by whatever name it is reached. Volta's copy is Volta's
to remove. A copy in the npx cache that nothing uses is npm's own cache: it is no reason
to act, and goes with the rest when there is one.

Where it can't promise that typing `sessionpipe` ends up starting the one clean copy, it
changes nothing and names the one line to run:

- a file that is not sessionpipe's sits where the copy's link goes: the line that moves
  it aside;
- the copy you type is where you may not write, and is not whole or not the newest: the
  `sudo npm install -g --prefix …` line that updates it where it is (after it,
  `sessionpipe reinstall` does the rest and leaves that copy as it is);
- the first `sessionpipe` on your PATH is a file npm did not make (a version manager's
  shim, a wrapper) and the command was not started through it: it can't tell which copy
  that file starts, and names no command, since none leads out by itself. Started through
  such a file (a shim starts npm's own link), the copy it runs from is taken to be the
  one you type: it is made the newest in place, and because that is taken and not read,
  no other installed copy is removed and the last line says so;
- what you type is not a copy npm installed (a checkout, a linked folder, the copy Volta
  keeps) and a copy npm installed needs repair: it leaves what you type alone. (With no
  npm copy here there is nothing to repair, and `doctor` says the same.)
- a folder that is not provably sessionpipe's sits where npm keeps the package (what an
  install that was cut off left, with no package.json to say what it is; a build): the
  line that moves it aside;
- the folder the command would go in is not on your PATH.

A line that moves something aside goes on through `npx` in the same line, since
`sessionpipe` may be nowhere to type once it has run. A copy it may not write is left,
with the one line that removes exactly what it would have removed (`sudo rm -r <the
folder> <its link>`). What a system drops into a folder by itself (`.DS_Store`,
`Thumbs.db`, `desktop.ini`) says nothing about whose the folder is, and goes with it.

Exit codes are `update`'s: `0` one copy (or nothing to repair); `3` the background
service is still at work on something of its own (it restarts by itself when it runs
the one copy; when it runs another copy, that copy stays until it is done, and the line
says to run this once more); `1` it stopped, or a copy is still there, with the one
command to run next; `2` a wrong argument. A run that stopped anywhere is finished by
running it again.

`sessionpipe doctor` names it where it is the answer: more than one copy, a copy that
is not whole, or a link to one that is gone. It reads the copies and runs none.
`sessionpipe update` stays the answer when there is one copy and it is not the newest.

A sessionpipe that keeps its files somewhere other than this computer's usual place (a
test, an agent's throwaway world) may only look at and remove copies inside its own
home folder, and none at all when that home is your real one.

## Session names from claude.ai

A session the Claude app starts on this machine gets its name from claude.ai, a few
seconds after its first message, and claude.ai never writes that name to the machine.
Out of the box sessionpipe reads only local files, so such a session goes out under
your first prompt cut to 50 characters while the Claude app shows another name.

```sh
sessionpipe titles on       # Claude Code sessions with a claude.ai link take claude.ai's name
sessionpipe titles refresh  # ask again about the last 30 days' sessions (--days N)
sessionpipe titles off      # local files only again (the default)
sessionpipe titles          # which one holds
```

With it on, the worker asks claude.ai for the name of each Claude Code session that has
a claude.ai link, a minute apart until claude.ai has named it, then every half hour. To
ask, it reads the sign-in Claude Code keeps for that config dir (the macOS keychain item
Claude Code writes, else `.credentials.json` in the config dir). It sends that token to
`api.anthropic.com` alone and keeps it nowhere: not in a file, an event, a log or a
sink. A token about to expire is skipped, never refreshed, so Claude Code's own login is
never touched. A name you gave the session here (`/rename`) still wins, and so does a
rename in the Claude app, which reaches the transcript without any of this.

`titles on` (and `titles refresh`) also asks about every session of the last 30 days
and sends each one a receiver already has under another name again, as
`session.backfill` with claude.ai's name, so finished sessions are renamed too, not only
the ones that run again. It prints how many it found named and how many it sent.

## At the terminal

`sessionpipe doctor` is the one place that says whether this computer is fine. It
starts with a verdict (`All good`, or how many things need attention), then what it
looked at in groups (this computer and its background service, the agents and their
hooks, where it reports, who can message it and whether that is live, the accounts,
updates), and ends with **To fix**: one sentence and one command each, in the order to
run them. `sessionpipe status` is the same in a few lines, without the slow checks.

`doctor` exits 1 when **To fix** holds a command for you to run, and 0 otherwise. What
only needs waiting for or knowing about (a slow hook, a receiver that hasn't answered
yet, a disk that was full and has room again, hooks an agent's own setting turns off)
is on the page and counted in the verdict, and leaves the exit code at 0: a script that
reads the code does not fail because this computer was busy. `doctor --json` exits 0
whatever it finds, as it always has, and so does `status`. A command under **To fix**
quotes any path, name or address a shell would otherwise act on, so it can be pasted
as it stands.

What only the service's log used to know is on that page: a disk that filled up, a key
it can't read from the keychain, a pool with no account left to try, a receiver that
hasn't answered. Whether Claude Code is signed in is asked of the running service over
its socket, since a shell over ssh can't read a Mac's login keychain and would only
guess; and a service that launchd, systemd or Task Scheduler doesn't have at all is said
to be that,
not merely "offline".

`sessionpipe control status` is a page for a person at a terminal, and the JSON it
always printed when piped or given `--json`, which is what scripts read.

Colour is on at a terminal and never in a pipe. At a terminal `--no-color` turns it
off, `NO_COLOR` too, `TERM=dumb` too, and `FORCE_COLOR=1` turns it on whatever
`NO_COLOR` says. `--no-color` may stand anywhere on the line: it is taken out before
the command reads its arguments. Nothing is said by colour alone: every state has a
mark (`✓`, `!`, `✗`, `·`) and a word. Lines fold at the terminal's width, under their
own text and never inside a command; a pipe gets whole lines. The old Windows console
gets `√` and `×`, which its fonts have.

A command that fails exits 1. Where stderr is a terminal it prints two lines: `error`
with what is wrong, and `try` with the one command to run next. That command is the
one the code that failed names (pair again, list the pool's accounts), or the failing
command's own `--help`; it is never taken from the message, which may be a receiver's
or npm's words. Where stderr is not a terminal it prints the one line it always has,
`sessionpipe: <message>`.

Words that are not sessionpipe's own (a receiver's reason or last error, npm's last
lines, a name from a file) are shown as words. Escape sequences, other control
characters and the characters that turn the writing direction round are taken out of
every line written for a person, at a terminal and in a pipe, and a line break inside
such a value becomes a space, so it can't clear the screen, set the window's title or
start a line that looks like one of sessionpipe's.

For a program, nothing it reads is touched: hook output, the worker, the status line,
every `--json` and the daemon's log are as they were, and so is `ask <agent>`. When a
program runs `control pair` (not at a terminal), its lines are the ones it has always
written, to the byte: the link, `The page shows these digits too: 123456` or
`enter:  123 456`, `✓ Paired with …`, `Daemon: …`. At a terminal the link and the
digits stand each on a line of their own, and that last line starts `Background
service:`. `sink list` and `pool` keep their old lines in a pipe too.

Some lines are worded anew wherever they are written. `doctor`, `status` and `--help`
are new pages. `install` says `This computer: <name>` where it said `Machine: <name>`;
`ask on`, `ask off` and `pool on` say `Background service: …` where they said
`Daemon: …`; and a few sentences say "the background service" and "this computer" where
they said "the control daemon" and "this machine". In `doctor --json` the shape is the
same: `claude_accounts[].signed_in` is now what the running background service sees
where it can be asked (this shell's view where it can't), and `warnings` may hold three
new strings, for a service that launchd or systemd doesn't have, a disk that is or was
full, and a pool with no account that has room.

## Help and status JSON

`sessionpipe <command> --help` (or `-h`) prints usage and exits successfully before
running the command. This also works after operands and for nested commands, such
as `sessionpipe sink remove example --help` and `sessionpipe control pair example --help`.

`sessionpipe status --json` prints one JSON object. Its shared fields use the same
names and meanings as `doctor --json`:

| Field | Shape / meaning |
|---|---|
| `version`, `machine`, `state`, `config` | Strings; state and config are absolute paths. |
| `harnesses` | Object keyed by harness name; each value is an array of `{file, state, note?}` hook checks. `file` uses `~` for home, as doctor does. Includes detected **or configured** harnesses. |
| `sinks` | Array of `{name, url, tier, max_tier, pii, tools, control, paused, pending_sessions}`. `tier` is the configured tier; the effective tier is `min(tier, max_tier ?? 3)`. `max_tier` and `paused` are `null` when unset. `tools` is which tool events the sink is sent (`all`, `main`, `beat`), its default resolved. No token or secret is included. |
| `timing` | `{n, p50, p95}` from the last 100 local hook timings, in milliseconds; `null` when unavailable. |
| `update` | Doctor's update summary: `{auto, off, last_check, latest, last_error, pending, updated, failed}`. `auto` is boolean; absent details are `null`. |
| `jobs` | Hook events waiting in the local jobs directory, counted among its first 1000 entries (so 1000 can mean more); zero when absent. |

`pending_sessions` counts outbox session files with bytes beyond that sink's cursor,
including paused sinks; it counts files, not individual events. Empty collections
are `{}` / `[]`. Status omits doctor's active hook benchmark, login/keychain checks,
and warnings. Both commands still check hook installation, which can run
`gemini --version` (up to four seconds) when `tools.enableHooks` is unset. JSON is an
output format, not a promise of constant-time diagnostics.

---

Docs and the protocol: [sessionpipe.org](https://sessionpipe.org) · Source:
[github.com/spacesheep-dev/sessionpipe](https://github.com/spacesheep-dev/sessionpipe) · Apache-2.0.
Provided as-is; check what a sink receives with `sessionpipe tail` before you point it anywhere.
