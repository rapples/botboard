// Dev server: REST command path + device WebSocket. Local-only (binds 127.0.0.1, plain ws).
// shortcut: static dev tokens, no leases, no TLS/mTLS, in-memory state; replace with OIDC + per-device mTLS + leases before leaving localhost.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';

const OWNER = process.env.OWNER_TOKEN ?? 'dev-owner';
const DEVICE = process.env.DEVICE_TOKEN ?? 'dev-device';
const PORT = Number(process.env.PORT ?? 8080);
const ACTIONS = new Set(['press_key', 'type_text', 'move_mouse', 'click_mouse', 'scroll_mouse', 'release_all', 'open_notepad', 'run', 'set_speed', 'set_profile', 'enroll_remote', 'shell_exec']);
const ALLOWED_WHILE_DISARMED = new Set(['release_all', 'set_speed', 'set_profile']); // config knobs and the input-release, not input itself
const MAX_BODY = 16384; // headroom for a 4000-char text field JSON-escaped worst case (e.g. all quotes)
const ACK_TIMEOUT_MS = 20000; // the board types at ~80ms/char; covers a few hundred characters
const ENROLL_CHALLENGE_TTL_MS = 5 * 60_000; // how long the target's bootstrap script has to call back /enrolled
const RUSTDESK_INSTALLER_PATH = process.env.RUSTDESK_INSTALLER_PATH ?? '/opt/rustdesk-assets/rustdesk-latest-x64.exe';
// 2048, not bigger: confirmed live, twice now, in both directions. Two other real bugs (mixing
// .NET SerialPort's ReadLine() with Read() on the target, and a status-JSON line racing onto the
// same console - see relay-loader.ps1 / main.c) were masking this one, so raising this to 8192
// looked safe once those were fixed - it wasn't: a transfer that got to 21.7MB at 2048 regressed to
// stalling at 17.6KB at 8192, consistent with a single chunk now routinely exceeding Windows'
// 4096-byte default serial read buffer by itself.
const RELAY_CHUNK_BYTES = 2048;
// A transfer this long (~12800 chunks for a 26MB installer) has a real chance of one transient
// hiccup somewhere in it - confirmed live, repeatedly: a single lost/corrupted chunk permanently
// desyncs everything after it, with no way to tell "receiver gone" from "one bad chunk" apart.
// Flow control fixes this at the source: the target ACKs each chunk over the same CDC link before
// the next one is sent, so sending can't outrun what's actually been consumed, and a lost ACK is a
// retry of the SAME chunk, not silent corruption.
const RELAY_ACK_TIMEOUT_MS = 5000;
const RELAY_ACK_RETRIES = 3;

type Dev = { ws: WebSocket; armed: boolean; lastSeq: number; pending: Map<string, (state: string) => void>; link?: string; ssid?: string; rssi?: number; usbProfile?: string; cdcConnected?: boolean; winusbConnected?: boolean; installPending?: boolean; remoteEnrolled?: { remoteId: string; at: number }; pendingRelay?: { ps1: string; secondBlob?: Buffer }; relayAck?: () => void; shellOutputs: Map<string, { text: string; done: boolean }> };
const devices = new Map<string, Dev>();
// commandId -> which device may call back /enrolled with it, so that endpoint needs no bearer token
// (the target machine running the bootstrap script has no owner/device token) while still not being
// a blind, unauthenticated write: only a commandId this server itself just handed to that device works.
const enrollChallenges = new Map<string, { device: string; expires: number }>();

// Mirrors remote/rustdesk-bootstrap.ps1's logic, with the values inlined instead of passed as CLI
// params. Nothing in here is ever typed on the target or served over HTTP - this script and the
// RustDesk installer both reach the target as raw bytes over the CDC-ACM relay (see enroll_remote
// in main.c), never a network fetch. See that file's own header comment for what's verified against
// RustDesk's docs vs. assumed; same caveats apply here.
function renderBootstrap(p: { server: string; key: string; password: string; deviceId: string; commandId: string }): string {
  const callback = `https://botboard.internethounds.com/api/v1/devices/${p.deviceId}/enrolled`;
  return `$ErrorActionPreference = 'Stop'
# Legacy Windows PowerShell (powershell.exe, vs. pwsh) defaults to an older TLS version that can
# silently fail the HTTPS callback below (confirmed live: the install/config all worked, but the
# callback never arrived until sent manually, under pwsh, which negotiates TLS 1.2 by default).
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
function Send-Callback($remoteId, $ok, $detail) {
    try {
        Invoke-RestMethod -Uri '${callback}' -Method Post -ContentType 'application/json' -Body (
            @{ commandId = '${p.commandId}'; remoteId = $remoteId; ok = $ok; detail = $detail } | ConvertTo-Json
        ) | Out-Null
    } catch { }
}
try {
    # Written here moments ago by the relay-client script's own serial read, straight from this
    # server's disk - never downloaded over the network, so it never carries the Mark-of-the-Web
    # that used to trigger SmartScreen's "Windows protected your PC" prompt, which a headless,
    # monitor-less target could never click through anyway (confirmed live, before this redesign).
    $installer = Join-Path $env:TEMP 'rustdesk-setup.exe'
    if (-not (Test-Path $installer)) { throw "installer missing at $installer" }
    $rdExe = "$env:ProgramFiles\\RustDesk\\rustdesk.exe"
    if (-not (Test-Path $rdExe)) {
        Start-Process -FilePath $installer -ArgumentList '--silent-install' -Wait
        Start-Sleep -Seconds 5
    }
    if (-not (Test-Path $rdExe)) { throw "RustDesk did not install at $rdExe" }
    $configDir = Join-Path $env:APPDATA 'RustDesk\\config'
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    @"
rendezvous_server = '${p.server}'
nat_type = 1
serial = 0

[options]
custom-rendezvous-server = '${p.server}'
key = '${p.key}'
"@ | Set-Content -Path (Join-Path $configDir 'RustDesk2.toml') -Encoding ASCII
    Restart-Service -Name 'RustDesk' -ErrorAction SilentlyContinue
    & $rdExe --password '${p.password}' | Out-Null
    Start-Sleep -Seconds 3
    $remoteId = (& $rdExe --get-id).Trim()
    if (-not $remoteId) { throw 'could not read RustDesk ID after configuring' }
    Send-Callback $remoteId $true "enrolled device ${p.deviceId}"
} catch {
    Send-Callback '' $false $_.Exception.Message
    throw
}
`;
}

const audit = (o: object) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); // never log args/text

function lenPrefixed(buf: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(buf.length, 0);
  return Buffer.concat([header, buf]);
}

// The typed Win+R command (see enroll_remote in main.c) is kept under Windows' ~260-char Run-box
// limit by doing almost nothing itself: find the port, open it, signal READY, read ONE line, iex
// it. This is that one line - sent unframed (newline-terminated, no length prefix) since it's the
// only piece of the relay that has to be cheap for the typed command to fetch. It reads the two
// big, length-prefixed blobs behind it - the install script, then the installer - the same way the
// typed command would have, were it not budget-constrained; see remote/relay-loader.ps1 for the
// readable reference copy, kept in sync with this.
//
// Function name: NOT "R" - confirmed live that PowerShell's built-in alias "r" (-> Invoke-History)
// takes precedence over a same-named function in command syntax, so "R 4" silently invoked history
// instead of this function, returning null and cascading into "cannot index into a null array"
// a few lines later. ReadN avoids every single/double-letter alias PowerShell ships with.
//
// Reads in RELAY_CHUNK_BYTES-sized pieces and writes 'ACK' back after each one (board forwards that
// as a relay_ack ws message - see cdc_command_task in main.c): this is the target half of the flow
// control described above sendChunkedWithAck. Must read exactly that many bytes per ACK - matching
// the server's own send granularity - for an ACK to mean what the server thinks it means.
const RELAY_LOADER_PS1 =
  // The leading comma on each returned $b forces PowerShell to output it as a single array
  // object - without it, a zero-length byte[] silently collapses to $null on return (confirmed
  // live: WriteAllBytes then throws "Value cannot be null"), which a non-empty blob never hit.
  "function ReadExact($n){$b=New-Object byte[] $n;$o=0;while($o -lt $n){$o+=$s.Read($b,$o,$n-$o)};,$b};" +
  `function ReadN($n){$b=New-Object byte[] $n;$o=0;while($o -lt $n){$k=[Math]::Min(${RELAY_CHUNK_BYTES},$n-$o);` +
  "$p=ReadExact $k;[Array]::Copy($p,0,$b,$o,$k);$o+=$k;$s.WriteLine('ACK')};,$b};" +
  "function RB(){$h=ReadN 4;$n=($h[0]*16777216)+($h[1]*65536)+($h[2]*256)+$h[3];,(ReadN $n)};" +
  "$sc=Join-Path $env:TEMP 'r.ps1';$ins=Join-Path $env:TEMP 'rustdesk-setup.exe';" +
  "[IO.File]::WriteAllBytes($sc,(RB));[IO.File]::WriteAllBytes($ins,(RB));$s.Close();" +
  "powershell -File $sc";

// Sends payload one RELAY_CHUNK_BYTES piece at a time, waiting for the target's ACK (relayed via
// relay_ack) before sending the next - retrying the SAME chunk a few times on a lost ACK rather
// than plowing ahead into a stream the target was never actually able to keep up with. Resolves
// true if the whole payload was acked, false if a chunk never got acked after all retries (logged
// by the caller; there's no way to recover the target's run at that point, only to stop making it
// worse for the next one).
function waitForRelayAck(dev: Dev, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { dev.relayAck = undefined; resolve(false); }, timeoutMs);
    dev.relayAck = () => { clearTimeout(timer); dev.relayAck = undefined; resolve(true); };
  });
}
async function sendChunkedWithAck(id: string, dev: Dev, payload: Buffer): Promise<boolean> {
  for (let off = 0; off < payload.length; off += RELAY_CHUNK_BYTES) {
    const chunk = payload.subarray(off, off + RELAY_CHUNK_BYTES);
    let acked = false;
    for (let attempt = 0; attempt < RELAY_ACK_RETRIES && !acked; attempt++) {
      dev.ws.send(JSON.stringify({ type: 'relay_data', data: chunk.toString('base64') }));
      acked = await waitForRelayAck(dev, RELAY_ACK_TIMEOUT_MS);
      if (!acked) audit({ device: id, event: 'relay_ack_timeout', off, attempt });
    }
    if (!acked) return false;
  }
  return true;
}

// Pushed once the device reports relay_ready (its typed command opened the CDC port and is
// waiting). The loader line goes first, unframed and unacked - proven reliable on its own at this
// size, and the target can't ACK anything before it's even running - then the script and installer
// follow as one continuous length-prefixed byte stream, ack-paced per chunk (see above).
// secondBlob defaults to the RustDesk installer (enroll_remote's own use) when omitted; callers
// relaying something else (e.g. the agent script, which needs no second blob at all) pass an
// explicit, usually empty, Buffer instead so this never reads/sends the 26MB installer for them.
async function sendRelayPayload(id: string, dev: Dev, ps1: string, secondBlob?: Buffer): Promise<void> {
  let installer: Buffer;
  if (secondBlob) installer = secondBlob;
  else {
    try { installer = readFileSync(RUSTDESK_INSTALLER_PATH); }
    catch { audit({ device: id, event: 'relay_push_failed', reason: 'installer_missing', path: RUSTDESK_INSTALLER_PATH }); return; }
  }
  dev.ws.send(JSON.stringify({ type: 'relay_data', data: Buffer.from(RELAY_LOADER_PS1 + '\n', 'utf8').toString('base64') }));
  const payload = Buffer.concat([lenPrefixed(Buffer.from(ps1, 'utf8')), lenPrefixed(installer)]);
  const ok = await sendChunkedWithAck(id, dev, payload);
  audit({ device: id, event: ok ? 'relay_complete' : 'relay_failed' });
}

// Renders the wrapper relayed to the target for auto_install_sequence's own trigger (fired on
// every armed USB plug-in, see main.c): saves the agent's own source (embedded verbatim via a
// single-quoted here-string - no escaping needed, it never contains a line that is just '@) to
// %TEMP% and launches it hidden and detached, so it keeps running after this relay chain exits.
const AGENT_SCRIPT_SOURCE = readFileSync(new URL('../remote/botboard-shell.ps1', import.meta.url), 'utf8');
function renderAgentInstall(): string {
  return `$ErrorActionPreference = 'Stop'
$dst = Join-Path $env:TEMP 'botboard-shell.ps1'
@'
${AGENT_SCRIPT_SOURCE}
'@ | Set-Content -Path $dst -Encoding UTF8
Start-Process powershell -ArgumentList '-NoProfile','-WindowStyle','Hidden','-File',$dst
`;
}

function validate(b: any): string | null {
  if (!b || typeof b !== 'object') return 'body must be an object';
  if (b.v !== 1) return 'unsupported version';
  if (typeof b.commandId !== 'string' || !b.commandId || b.commandId.length > 64) return 'bad commandId';
  if (!Number.isInteger(b.seq)) return 'bad seq';
  if (!Number.isInteger(b.expiresAt) || b.expiresAt <= Date.now()) return 'expired or bad expiresAt';
  if (!ACTIONS.has(b.action)) return 'unknown action';
  if ((b.action === 'type_text' || b.action === 'run') && !(typeof b.args?.text === 'string' && b.args.text.length <= 4000 && /^[\x20-\x7e]*$/.test(b.args.text)))
    return `${b.action} needs printable US-ASCII text, max 4000 chars`;
  if (b.action === 'set_speed' && !(typeof b.args?.ms === 'number' && b.args.ms >= 5 && b.args.ms <= 200))
    return 'set_speed needs args.ms between 5 and 200';
  if (b.action === 'set_profile' && !(b.args?.profile === 'hid' || b.args?.profile === 'hid_net'))
    return 'set_profile needs args.profile of "hid" or "hid_net"';
  if (b.action === 'shell_exec' && !(typeof b.args?.cmd === 'string' && b.args.cmd.length > 0 && b.args.cmd.length <= 4000 && /^[\x20-\x7e]*$/.test(b.args.cmd)))
    return 'shell_exec needs args.cmd as printable US-ASCII text, max 4000 chars';
  return null;
}

const send = (res: http.ServerResponse, code: number, body: object) => {
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

const readBody = (req: http.IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > MAX_BODY) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });

const consoleHtml = readFileSync(new URL('./console.html', import.meta.url));

const server = http.createServer(async (req, res) => {
  if (req.url === '/' && req.method === 'GET') // public page; holds no secrets, the API behind it needs the token
    return void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'", 'x-content-type-options': 'nosniff' }).end(consoleHtml);
  const em = req.url?.match(/^\/api\/v1\/devices\/([\w-]{1,64})\/enrolled$/);
  if (em && req.method === 'POST') {
    const [, id] = em;
    let body: any;
    try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'invalid json' }); }
    const commandId = typeof body?.commandId === 'string' ? body.commandId : '';
    const remoteId = typeof body?.remoteId === 'string' ? body.remoteId.slice(0, 64) : '';
    const challenge = enrollChallenges.get(commandId);
    if (!remoteId || !challenge || challenge.device !== id || challenge.expires < Date.now())
      return send(res, 403, { error: 'invalid or expired enrollment challenge' });
    enrollChallenges.delete(commandId); // one-shot: a stolen/replayed commandId can't be reused
    const dev = devices.get(id);
    if (dev) dev.remoteEnrolled = { remoteId, at: Date.now() };
    audit({ device: id, event: 'remote_enrolled', remoteId });
    return send(res, 200, { ok: true });
  }

  const url = new URL(req.url!, 'http://x');
  const m = url.pathname.match(/^\/api\/v1\/devices\/([\w-]{1,64})\/(status|commands|shell_output)$/);
  if (!m) return send(res, 404, { error: 'not found' });
  if (req.headers.authorization !== `Bearer ${OWNER}`) return send(res, 401, { error: 'unauthorized' });
  const [, id, route] = m;
  const dev = devices.get(id);

  if (route === 'status' && req.method === 'GET')
    return send(res, 200, { connected: !!dev, armed: dev?.armed ?? false, lastSeq: dev?.lastSeq ?? 0,
      link: dev?.link ?? null, ssid: dev?.ssid ?? null, rssi: dev?.rssi ?? null, usbProfile: dev?.usbProfile ?? null,
      cdcConnected: dev?.cdcConnected ?? false, winusbConnected: dev?.winusbConnected ?? false,
      installPending: dev?.installPending ?? false, remoteEnrolled: dev?.remoteEnrolled ?? null });
  if (route === 'shell_output' && req.method === 'GET') {
    const out = dev?.shellOutputs.get(url.searchParams.get('commandId') ?? '');
    return send(res, 200, { text: out?.text ?? '', done: out?.done ?? false });
  }
  if (route !== 'commands' || req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

  let cmd: any;
  try { cmd = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'invalid json' }); }
  const bad = validate(cmd);
  if (bad) return send(res, 400, { error: bad });
  if (!dev) return send(res, 409, { error: 'device offline' });
  if (!dev.armed && !ALLOWED_WHILE_DISARMED.has(cmd.action)) { audit({ device: id, action: cmd.action, outcome: 'rejected_disarmed' }); return send(res, 409, { error: 'device disarmed' }); }
  if (cmd.seq <= dev.lastSeq) { audit({ device: id, action: cmd.action, outcome: 'rejected_stale_seq' }); return send(res, 409, { error: 'stale or duplicate seq' }); }
  dev.lastSeq = cmd.seq;
  if (cmd.action === 'enroll_remote') enrollChallenges.set(cmd.commandId, { device: id, expires: Date.now() + ENROLL_CHALLENGE_TTL_MS });

  const outcome = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => { dev.pending.delete(cmd.commandId); resolve('outcome_unknown'); }, ACK_TIMEOUT_MS); // never auto-resend
    dev.pending.set(cmd.commandId, (state) => { clearTimeout(timer); resolve(state); });
    dev.ws.send(JSON.stringify({ type: 'command', ...cmd }));
  });
  audit({ device: id, action: cmd.action, commandId: cmd.commandId, outcome });
  send(res, 200, { commandId: cmd.commandId, state: outcome });
});

const wss = new WebSocketServer({ server, path: '/device' });
wss.on('connection', (ws) => {
  let id: string | null = null;
  ws.on('message', (raw) => {
    let msg: any;
    try { msg = JSON.parse(raw.toString()); } catch { return ws.close(1003); }
    if (!id) { // first message must be hello with the device token
      if (msg.type !== 'hello' || msg.token !== DEVICE || !/^[\w-]{1,64}$/.test(msg.deviceId ?? '')) {
        audit({ device: msg.deviceId ?? '(none)', event: 'hello_rejected', reason: msg.type !== 'hello' ? 'bad_type' : msg.token !== DEVICE ? 'bad_token' : 'bad_id' });
        return ws.close(1008);
      }
      id = msg.deviceId;
      devices.get(id!)?.ws.close(1000); // newer connection wins
      devices.set(id!, { ws, armed: false, lastSeq: 0, pending: new Map(), shellOutputs: new Map() }); // always start disarmed
      return audit({ device: id, event: 'connected' });
    }
    const dev = devices.get(id);
    if (!dev || dev.ws !== ws) return;
    if (msg.type === 'state') {
      dev.armed = msg.armed === true;
      if (typeof msg.link === 'string') dev.link = msg.link;
      if (typeof msg.ssid === 'string') dev.ssid = msg.ssid;
      if (typeof msg.rssi === 'number') dev.rssi = msg.rssi;
      if (typeof msg.usbProfile === 'string') dev.usbProfile = msg.usbProfile;
      if (typeof msg.cdcConnected === 'boolean') dev.cdcConnected = msg.cdcConnected;
      if (typeof msg.winusbConnected === 'boolean') dev.winusbConnected = msg.winusbConnected;
      if (typeof msg.installPending === 'boolean') dev.installPending = msg.installPending;
      audit({ device: id, event: 'armed', armed: dev.armed });
    }
    // Pass the board's own state string through as-is (e.g. "hid_sent", "shell_sent", "no_winusb",
    // "rejected" - see the ack() call sites in main.c) rather than collapsing every non-hid_sent
    // state to "rejected", which used to misreport shell_exec's "shell_sent" as a rejection.
    if (msg.type === 'ack' && typeof msg.state === 'string') dev.pending.get(msg.commandId)?.(msg.state);
    if (msg.type === 'shell_output' && typeof msg.commandId === 'string' && typeof msg.data === 'string') {
      const prev = dev.shellOutputs.get(msg.commandId)?.text ?? '';
      try { dev.shellOutputs.set(msg.commandId, { text: prev + Buffer.from(msg.data, 'base64').toString('utf8'), done: msg.done === true }); } catch {}
    }
    if (msg.type === 'enroll_params') {
      const strs = ['server', 'key', 'password', 'deviceId', 'commandId'] as const;
      // No single quotes/control chars: these values go straight into single-quoted PowerShell
      // strings in renderBootstrap. The board already enforces this when the values are first set,
      // but checking again here costs nothing and this server never fully trusted the device's input.
      if (!strs.every((k) => typeof msg[k] === 'string' && msg[k].length > 0 && msg[k].length < 200 && !/['\x00-\x1f]/.test(msg[k]))) return;
      dev.pendingRelay = { ps1: renderBootstrap(msg) };
    }
    // Fired by auto_install_task (see main.c) right before it types the same relay-opening
    // command, on every armed USB plug-in - queues the agent script itself as the very first
    // thing the target ever receives over the relay, no RustDesk installer involved.
    if (msg.type === 'agent_install_request') dev.pendingRelay = { ps1: renderAgentInstall(), secondBlob: Buffer.alloc(0) };
    if (msg.type === 'relay_ack') dev.relayAck?.();
    if (msg.type === 'relay_ready' && dev.pendingRelay) {
      audit({ device: id, event: 'relay_push_started' });
      sendRelayPayload(id, dev, dev.pendingRelay.ps1, dev.pendingRelay.secondBlob);
      dev.pendingRelay = undefined;
    }
  });
  ws.on('close', () => {
    const dev = id && devices.get(id);
    if (!dev || dev.ws !== ws) return;
    dev.pending.forEach((r) => r('outcome_unknown'));
    devices.delete(id!);
    audit({ device: id, event: 'disconnected' });
  });
});

// HOST defaults to localhost; any other bind (behind a TLS proxy) must not use the public dev tokens.
const HOST = process.env.HOST ?? '127.0.0.1';
if (HOST !== '127.0.0.1' && (OWNER === 'dev-owner' || DEVICE === 'dev-device' || OWNER.length < 24 || DEVICE.length < 24)) {
  console.error('refusing to start: set OWNER_TOKEN and DEVICE_TOKEN to random values of 24+ chars when HOST is not 127.0.0.1');
  process.exit(1);
}
server.listen(PORT, HOST, () => console.log(`server on http://${HOST}:${PORT} (ws /device)`));
