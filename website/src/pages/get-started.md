# Get started

## Install the CLI

{{install:started}}

Homebrew pulls Node automatically. The `curl` script uses your Node 20+ if present, or downloads a private, SHA-256-verified Node LTS runtime into `~/.local/share/sessionpipe/runtime/node` without touching your system PATH.

## To a receiver, in one command

```sh
sessionpipe connect your-receiver.example
```

(Or without installing first: `npx sessionpipe connect your-receiver.example`, or `curl -fsSL https://sessionpipe.org/install.sh | sh -s -- --connect your-receiver.example`.)

Run it on each machine your agents run on: a laptop, a lab workstation over ssh, a cloud box. It prints a link and six digits. Open the link on any device where you're signed in to the receiver, check that its page shows the same digits, and approve with that device's passkey. The link is what pairs the machine, so open it yourself and don't paste it anywhere; the digits are only a check that the page belongs to this terminal. That approval hands the machine both its control token and its sessions key, so there is nothing to copy. Then, without asking:

- **Hooks** for every harness here, and every Claude Code account (`~/.claude`, `~/.claude-*`). Hooks run `~/.local/share/sessionpipe/sessionpipe-hook`, which outlives a Node upgrade or `nvm uninstall`.
- **A sink at tier 2** (prompts and answers, secrets removed; `--tier` to change it), capped at the receiver's `max_tier`.
- **Signed messages**: the control daemon, in safe mode unless `--mode auto`, for the folder you ran it in, or the folders your recent sessions ran in when you ran it from your home folder (never the home folder itself).
- **Keys** in the macOS Keychain, or the Secret Service keyring in a Linux desktop session; otherwise a `0600` file, which is what a headless server has. `sessionpipe secrets` shows where each one is.
- **The daemon keeps running after you log out** (systemd linger on Linux; a background launchd agent on a Mac nobody is logged in to). On Windows a scheduled task starts it when you log on, with no window and no administrator rights.
- Each Claude Code account it finds, and whether it's **signed in** as this machine sees it: a message you send starts a headless run with that login.

Run it again any time; it only fixes what's missing. `sessionpipe doctor` checks all of the above.

## In the Claude desktop app

The desktop app runs the same hooks, so its sessions report like any other. To message one from another device, say this in that session:

```text
Run `sessionpipe wait` as a background command, with the longest timeout you can.
```

Your messages then arrive in that session, in the app, and its answers go back to you by themselves. A message sent while the session is mid-turn lands when the turn ends. This needs no `claude` command and no separate sign-in.

The `claude` command only matters when the daemon has to start Claude Code outside the app: a new session you start from the receiver, or a message to an app session that is neither running `sessionpipe wait` nor mid-turn (it runs headless, outside the app). That command has its own login, which the app doesn't share: `claude auth login` once if you want those too.

## 1. Install the hooks

```sh
npx sessionpipe install
```

Detects the harnesses on your machine (Claude Code, Codex, Gemini CLI, Antigravity, and more as adapters land), writes their hooks, installs itself globally if run through npx (a hook cannot start from an npx cache), and backfills the last 30 days of sessions into a local outbox. Nothing leaves the machine yet.

## 2. Watch, with no server

```sh
sessionpipe top              # live terminal dashboard of every agent here
sessionpipe tail --tier 1    # one event per line, filtered to a tier
```

`top` gives a zero-account local dashboard of every active session, permission prompt, tool call, and quota window. `tail` streams one event per line from the local outbox — exactly what a tier-1 sink would receive.

You can also manage reusable Agent Skills across Claude Code, Codex, Gemini CLI, Antigravity, and Cursor from `~/.agents/skills`:

```sh
sessionpipe skills list
sessionpipe skills add owner/skills-repo
```

## 3. Add a sink

```sh
sessionpipe sink add https://your-receiver.example --tier 1 --token <t>
sessionpipe status
```

`sink add` reads the receiver's `/.well-known/sessionpipe`, caps the tier at its `max_tier`, stores the token with mode 0600 and sends one heartbeat as a test. `status` shows the last 2xx per sink, queue depth and hook timing.

## The reference receiver

```sh
npx sessionpipe-receiver --port 7357 --token <t> --max-tier 3
```

or in Docker: `docker run -p 7357:7357 -v sessionpipe:/data ghcr.io/spacesheep-dev/sessionpipe-receiver`. Open `http://localhost:7357/` for the page: sessions grouped needs-you / working / recent, live.

<h2 id="sessionpipe-gui">sessionpipe-gui</h2>

A separate open-source project ([repository](https://github.com/spacesheep-dev/sessionpipe-gui)): every session on your machines, live, on one board, with search across your agents' history. The desktop apps for macOS and Linux are on the [home page](/#gui) and in [every release](https://github.com/spacesheep-dev/sessionpipe-gui/releases); they update themselves. On any system with Node 22.12 or later (or Node 20 from 20.19 on), Windows included:

```sh
npm i -g {{gui:tgz}}
sessionpipe-gui
```

It serves the board on `localhost:7373`, with a QR code for your phone. The desktop app needs that Node too; on first run it starts the GUI's receiver on this machine, and on macOS it also sends signed prompts, permission answers, and skill updates directly via Touch ID and the Secure Enclave.

## Send to spacesheep

On Pro or Team, one command and one approval at spacesheep.dev/pair:

```sh
npx -y sessionpipe@latest connect spacesheep.dev --mode auto
```

To report sessions only (any plan), make a **sessions-only** key at [spacesheep.dev/settings/api-keys](https://spacesheep.dev/settings/api-keys) (pick *Sessions only* beside the name), then:

```sh
npx -y sessionpipe install --sink https://spacesheep.dev --tier 2 --token <sessions-only ss_ key>
```

A sessions-only key can report sessions and turns and nothing else: no MCP, no deploys, no reads. It is the safe kind to leave in a sink config on every machine. A full `ss_` key still works here, but if it leaks from that file it opens the whole account.

## Send to a Slack webhook

`examples/slack-webhook/` in the repository is a Cloudflare Worker that receives tier-0 events and posts `attention.needed` to a channel: "needs you: Bash on misha-air".

## Uninstall

```sh
sessionpipe uninstall
```

Removes only the entries it wrote; every config file is byte-identical otherwise.
