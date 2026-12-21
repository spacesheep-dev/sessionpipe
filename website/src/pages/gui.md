# sessionpipe-gui

The control room for the agents you already run. Every coding-agent session on your machines on one live board, and every one you ever ran a keystroke away. Answer, steer and start them from your laptop or your phone. No account, no cloud, no telemetry.

A separate open-source project ([repository](https://github.com/spacesheep-dev/sessionpipe-gui)) that speaks the sessionpipe protocol: plain files on your disk, no database, no account, no service of ours in between. Release {{gui:version}}.

## What it does

- **One live board.** Every session, grouped in the order you would look: needs you, working, stale, idle, done.
- **Project shelves.** Star a project to see four sessions. Show more reveals the rest. Fold a shelf and the decisions strip still shows what needs you. Start a session with the shelf's + and choose whether to quote excerpts. Drag to move a session, with Undo. Choose Focus under Session list in Settings to see one project at a time.
- **Track usage across agents.** Watch live 5-hour and weekly quota windows and reset countdowns for Claude Code, Codex, and Antigravity in one view, in the sidebar footer, and inside New session.
- **Answer in place.** A session reads as a chat: allow or deny the open prompt, send the next message, attach images, stop a turn.
- **Read beside the board.** Open any session in a resizable split panel beside the board with independent scrolling and tabs.
- **One inbox.** Every open permission, question and error from every machine, newest first.
- **Search all of it.** ⌘K across every session and this machine's own agent history, sessions from before sessionpipe included, with the network down.
- **Start a session anywhere.** Pick the machine, the agent and the folder; that machine's own sessionpipe starts it. The GUI runs nothing.
- **Signed by you.** Every command is signed by your passkey and checked on the machine that runs the agent.
- **Skills across harnesses & devices.** Manage one canonical `~/.agents/skills` library, group local or Git-backed collections, link across Claude Code, Codex, Gemini CLI, Antigravity and Cursor, and push signed updates to paired machines (requiring passkey confirm for `scripts/`).
- **Configure this device in place.** Edit permission mode, allowed folders, agent-to-agent asking, Claude.ai titles and auto-updates for the machine running the GUI without leaving the app.
- **Views & plugins.** Switch between the board, Canvas and Office views, pick a skin, or enable plugins like ping-a-human — plain folders on disk with no store or account.

## Desktop apps

The same UI in a Tauri 2 app on the system's own web view. It connects to the receiver on this machine, and on first run it can start one for you as a service (that needs Node 22.12 or newer, or Node 20 from 20.19 on). A menu bar item and a Dock badge count what needs you; on a Mac it also sends, signed with a key in the Secure Enclave and Touch ID. It updates itself.

| Platform | Download |
|---|---|
| macOS 13 or newer, Apple silicon and Intel | [.dmg]({{gui:dmg}}), signed and notarized |
| Linux, x86-64 | [.deb]({{gui:deb}}) · [AppImage]({{gui:appimage}}) |
| Anything with Node 22.12 or 20.19, Windows included | npm, below |

## On your phone or tablet

On iPhone and Android, tap a session to read it. On a wider screen, such as an iPad or an unfolded iPhone Duo, the list sits beside the chat. Your computer serves the page. Scan the QR code sessionpipe-gui prints and the board is there. Sending needs https and a passkey: the same Wi-Fi with the GUI's own certificate (`--tls`), or Tailscale from anywhere. Add it to your home screen and it opens like an app. A native iPhone build runs in the simulator; it isn't released yet.

## Install with npm

```sh
npx github:spacesheep-dev/sessionpipe-gui      # try it straight from GitHub
npm i -g {{gui:tgz}}                           # keep it on your PATH
```

Then `npx sessionpipe install` on each machine whose sessions you want on the board. It runs on port 7373. `sessionpipe-gui --demo` fills the board with a synthetic team.
