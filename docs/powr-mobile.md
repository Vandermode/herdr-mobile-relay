# Herdr Remote Control

## Connect from Windows or macOS

1. Download the native controller archive for your OS and processor from the
   [fork releases](https://github.com/Vandermode/herdr-mobile-relay/releases).
   Compare its SHA-256 with the checksum published in that release.
2. Extract the entire `remote-control` folder under `~/.config/herdr-app/mods/`
   (Windows uses `%USERPROFILE%\.config\herdr-app\mods\`). Use the mods directory
   of your actual Herdr app home if you have overridden it.
3. On a Herdr desktop that can reach the host, open **Powr Pack → Remote Control**,
   select the sharing host, and choose **Pair device → Copy pairing link**.
   Transfer that one-time invitation privately to the receiving computer.
4. On that computer, open **Open Remote Workspace** in the Herdr command palette,
   copy the invitation, and choose **Pair from Clipboard**. Select a session to
   see its output. On later launches use **Connect**. The native controller can
   reach the share over the internet even if SSH to the host is unavailable.

The controller remembers one share per OS user in Windows Credential Manager
or macOS Keychain. Enroll Windows, Mac and browser clients separately so they
can be revoked individually. Closing the Herdr pane leaves the host sessions running.
Pairing with a new host replaces the saved pairing on this computer.

## Set up a sharing host

The Linux `powr-mobile` executable serves one selected local Core workspace.
On a machine you administer, build the [guarded Linux Core](../core/README.md)
from the pinned v0.1.23 source. Start it with a private runtime directory
and connect the desktop workspace to that Core. The adapter uses Python 3.10+
with native Linux process descriptors (`os.pidfd_open`). For Python 3.10,
Switchr also needs a TOML reader (`tomli` or pip's bundled copy). The relay requires the Core's
`doc_flock_v1` feature. Install the matching Powr Pack checkout on this host
and the Powr desktop mod on the controlling computer. Provision the exact Core
socket and an installed Cloudflare Quick Tunnel client.

```sh
mkdir -p "$HOME/.local/bin"
go build -o "$HOME/.local/bin/powr-mobile" ./cmd/powr-mobile
powr-mobile configure "$HC_SOCKET" "$XDG_RUNTIME_DIR/powr-sessions" "$(command -v cloudflared)"
powr-mobile spaces
```

`HC_SOCKET` must be the actual absolute Unix socket of the chosen Core. A named
test Core can use its own home, socket, runtime and document. The helper never
imports the desktop's SSH inventory. Each host needs its own provisioning.

In **Powr Pack → Remote Control**, choose the machine and select a workspace to start sharing.
For a browser, choose **Pair device** and scan the QR. The browser opens the Pages client on
`vandermode.github.io/herdr-mobile-relay/`. The account controlling that entire
web origin and every other site served from the same browser origin are trusted.
The page runs only in a top-level window. Only the encrypted WebSocket endpoint is served through
the temporary tunnel. There is no public device-management or web deployment API.
Pairing tickets expire after ten minutes and are consumed at first enrollment.
New shares receive a new tunnel URL and require pairing again.

Use **Start a shareable session here** in the desktop panel, or start
`herdr-switchr shareable codex`, `herdr-switchr shareable claude`, or
`herdr-switchr shareable agy` inside the selected workspace. To choose a
registered account, append its Switchr alias, for example
`herdr-switchr shareable codex secondary`. Existing sessions
created with these launchers appear on the phone. Ordinary terminal sessions
continue to use the desktop. The phone shows output from the current share
binding, starting when the adapter first appears in the phone inventory.
No account history files are imported.

The relay follows the live workspace document, including new shareable tabs.
Structural edits advance its version. The adapter clears its mobile output,
retires pending mobile approvals and assigns a new generation on rebinding.
Reopen the row on the phone after an account change, process restart or layout
edit. Existing requests and drafts cannot operate on the new generation.
Codex and Claude support messaging, current-turn interruption and recognized
one-time permission requests. On the desktop, Switchr can move an idle
shareable instance to another confirmed account. It verifies the selected
conversation in the accounts' shared store before resuming. The phone must
reopen the replacement. Antigravity accounts maintain separate conversations.

With an ACP-capable Antigravity CLI the phone can send a message and cancel
the current turn. A recognized permission request is shown on the desktop,
where the operator can enter the displayed one-time allow or deny command.
The phone shows a desktop handoff. A CLI that supports only structured
streaming accepts messages; a version with neither interface runs on the
desktop. Treat a trusted phone as having the effective permissions of the
agent it can instruct.

Use **Revoke** to disconnect one phone, or **Stop sharing** to close the tunnel
and all phone connections. Both wait for admitted provider submissions before
confirming completion. If the relay crashes, a submission that has already
passed authorization may finish. Stopping leaves agent processes running.
The desktop CLI also supports `status`, `start WORKSPACE_ID`, `pair`, `revoke
CREDENTIAL_ID`, and `stop`. Pairing output contains a private invitation. Avoid
logging it. Activity records contain the action, opaque target identity and outcome.

The static client is built separately from the upstream general-purpose web app.
From the repository root run `bun run frontend/powr/build.ts` and `bun test
./frontend/powr/checks.ts`. Publish only `dist/powr-pages/`. Review client updates
before deployment. For rollback, stop the share and restore the matching reviewed
client, relay executable and Powr Pack version before pairing again.
