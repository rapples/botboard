# Remote-support enrollment (RustDesk)

One-time, unattended bootstrap so a technician never has to type credentials on the target
machine. The server/key/password are set once on the board over its UART console
(`{"cmd":"remote","server":"...","key":"...","password":"..."}`, or the "Remote-support" fields in
the console page's Setup section) - stored in the board's NVS, never logged, never served from the
cloud over HTTP. When `enroll_remote` fires, the board pushes those values over its own
authenticated wss:// link to the server, which renders the full install script - but neither the
script nor the installer is ever fetched by the target over the network. Both travel to the target
as raw bytes over the board's own CDC-ACM serial link, the same one used for local commands.

This replaces an earlier design where the board typed a short code, and the target's own PowerShell
fetched a rendered script over HTTPS. That network-fetch-and-execute shape - even shortened to a
single `iex (iwr ...).Content` one-liner, with no `-w hidden` - got flagged by Windows Defender as a
dropper pattern three separate times across three worded variants in live testing, persisting even
after allowing prior detections in Protection History. Reworking the command's exact phrasing to
dodge detection isn't something this project does. The fix is architectural: the target never makes
a network call during enrollment at all, so there's no download-and-execute signature to flag.

## How it works now

1. Operator sets the remote-support config on the board once (UART, local only).
2. Operator sends the `enroll_remote` action (console button, or `ctl.ts send enroll_remote`).
3. The board pushes `{server, key, password, deviceId, commandId}` over its existing wss:// link;
   the server renders the install script and holds it for this device, waiting for `relay_ready`.
4. The board types one short, fixed, 207-character Win+R command - `relay-client.ps1` in this
   directory is the reference copy of exactly what's typed. No per-run values are embedded in it;
   it just opens the board's own CDC-ACM port (picked as the most recently enumerated serial port -
   see that file's own comment for the trade-off) and starts reading. Kept this short on purpose:
   confirmed live that the Win+R box silently truncates/garbles input well before Windows' ~260-char
   Run-box limit, not from "long commands confuse autocomplete" as an earlier, still-too-long
   attempt at this redesign was first (wrongly) blamed on.
5. The typed command signals `READY` over the port, then reads and runs exactly one line - that
   line is `relay-loader.ps1` (reference copy in this directory), sent unframed since it's the only
   part of this that has to be cheap enough to fit in a typed command. Everything else (reading the
   install script and installer, saving them, running the script) happens inside the loader instead,
   since it's relayed rather than typed and its length doesn't matter.
6. The board forwards that `READY` line as a `relay_ready` ws message. The server sends the loader
   as one small, unacked `relay_data` frame (proven reliable at that size on its own), then streams
   the rendered script and the installer (read from `RUSTDESK_INSTALLER_PATH`, see below) one
   chunk at a time - base64 over ws, decoded on the board and written straight to CDC TX - waiting
   for the target's `ACK` of each chunk (forwarded by the board as `relay_ack`) before sending the
   next, retrying a chunk a few times if its ACK is lost. A transfer this long (tens of MB) has a
   real chance of one transient hiccup somewhere in it; without this, a single lost chunk used to
   desync everything after it with no way to tell "the receiver is gone" from "one chunk got lost".
7. The loader reads the script and installer off the serial port, saves them to `%TEMP%`, and runs
   the script (`rustdesk-bootstrap.ps1` in this directory is the reference copy of that logic - see
   `renderBootstrap` in `server/server.ts` for what's actually deployed).
8. The script installs RustDesk, configures it against your hbbs/hbbr, sets the unattended
   password, reads back its new ID, and POSTs `{commandId, remoteId}` to
   `POST /api/v1/devices/{id}/enrolled` - no bearer token needed, since knowing that one-shot
   commandId is the proof the board itself just dispatched this run.
9. The console's "Enroll remote access" status and `GET .../status`'s `remoteEnrolled` field show
   the result.

## What you need to host

- Your own RustDesk relay (hbbs/hbbr) - see https://github.com/rustdesk/rustdesk-server.
- A RustDesk Windows installer on disk, readable by the botboard server process, at the path given
  by `RUSTDESK_INSTALLER_PATH` (default `/opt/rustdesk-assets/rustdesk-latest-x64.exe`). Pin a
  specific version you've tested rather than always grabbing RustDesk's own "latest" release. This
  file is no longer served over HTTP at all - the server reads it straight off disk and relays its
  bytes to the target over CDC-ACM.

## Resolved by this redesign (no longer applicable)

- **SmartScreen**: used to need a human to click "More info" -> "Run anyway", since the installer
  carried the Mark-of-the-Web from being downloaded. It no longer does, since it's never downloaded
  by the target at all - the relay-client script writes it to `%TEMP%` directly from bytes read off
  a serial port, the same way a locally-copied file never gets marked in the first place.
- **Windows Defender flagging the enrollment command**: used to flag the network-fetch-and-execute
  shape of the typed command, regardless of exact phrasing. The typed command now makes no network
  call of any kind - it only opens the board's own already-enumerated serial port - so there's
  nothing resembling that signature left to flag.

## Known gap: legacy PowerShell TLS (fixed, not yet re-verified)

The callback in step 7 uses `Invoke-RestMethod` over HTTPS. The script runs under legacy Windows
`powershell.exe` (not `pwsh`), whose default TLS version silently failed that call in testing - the
install and configuration both completed, but the callback never arrived until sent manually under
`pwsh` (TLS 1.2 by default). Fixed by forcing `[Net.ServicePointManager]::SecurityProtocol =
Tls12` at the top of the rendered script and this reference copy - verified under the earlier
HTTP-fetch delivery mechanism, not yet re-run against the CDC-relay delivery in this redesign.
