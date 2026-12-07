// Spawns server + simulator on port 8099 and checks the safety rules end to end.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocket as WS } from 'ws';

const installerBytes = Buffer.from('fake-rustdesk-installer-bytes');
const installerPath = join(mkdtempSync(join(tmpdir(), 'smoke-rd-')), 'rustdesk-latest-x64.exe');
writeFileSync(installerPath, installerBytes);

const env = { ...process.env, PORT: '8099', SERVER_WS: 'ws://127.0.0.1:8099/device', RUSTDESK_INSTALLER_PATH: installerPath };
const server = spawn('node', ['server.ts'], { env, stdio: 'ignore' });
await sleep(800);
const sim = spawn('node', ['../simulator/board.ts'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
await sleep(800);

const base = 'http://127.0.0.1:8099/api/v1/devices/sim-1';
const call = (path: string, body?: object, token = 'dev-owner') =>
  fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
let seq = 0;
const cmd = (action: string, args?: object) => ({ v: 1, commandId: `c${++seq}`, seq, expiresAt: Date.now() + 5000, action, args });

try {
  assert.deepEqual(await (await call('/status')).json(), { connected: true, armed: false, lastSeq: 0, link: null, ssid: null, rssi: null, usbProfile: null, cdcConnected: false, winusbConnected: false, installPending: false, remoteEnrolled: null });
  assert.equal((await call('/status', undefined, 'wrong')).status, 401);
  const page = await fetch('http://127.0.0.1:8099/');
  assert.ok(page.status === 200 && (await page.text()).includes('Botboard Console'), 'console page must load');
  assert.equal((await call('/commands', cmd('type_text', { text: 'hi' }))).status, 409, 'disarmed must reject');
  assert.deepEqual(await (await call('/commands', cmd('set_profile', { profile: 'hid_net' }))).json(), { commandId: `c${seq}`, state: 'hid_sent' }, 'config knobs work while disarmed');
  assert.equal((await call('/commands', cmd('set_profile', { profile: 'bogus' }))).status, 400, 'bad profile value must reject');
  sim.stdin!.write('a'); await sleep(300);
  const ok = await call('/commands', cmd('type_text', { text: 'hi' }));
  assert.deepEqual(await ok.json(), { commandId: `c${seq}`, state: 'hid_sent' });
  assert.equal((await call('/commands', { ...cmd('press_key'), seq: 1 })).status, 409, 'stale seq must reject');
  assert.equal((await call('/commands', cmd('type_text', { text: 'é' }))).status, 400, 'non-ASCII must reject');
  assert.equal((await call('/commands', { ...cmd('press_key'), expiresAt: 1 })).status, 400, 'expired must reject');
  const enroll = cmd('enroll_remote');
  assert.deepEqual(await (await call('/commands', enroll)).json(), { commandId: enroll.commandId, state: 'hid_sent' });
  const enrolledCall = (body: object) => fetch(`${base}/enrolled`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await enrolledCall({ commandId: 'not-the-real-one', remoteId: 'x' })).status, 403, 'wrong commandId must reject');
  assert.equal((await enrolledCall({ commandId: enroll.commandId, remoteId: 'rd-12345' })).status, 200);
  assert.equal((await (await call('/status')).json()).remoteEnrolled.remoteId, 'rd-12345', 'status must reflect the enrollment');
  assert.equal((await enrolledCall({ commandId: enroll.commandId, remoteId: 'rd-67890' })).status, 403, 'a consumed commandId must not be reusable');

  // enroll_remote's CDC-ACM relay: a raw device connection pushes enroll_params, then signals
  // relay_ready; the server must push the loader line (unacked) then the rendered script and
  // installer as ack-paced relay_data frames - one chunk, wait for this fake target's relay_ack,
  // then the next - so this also exercises the flow-control path, not just the byte layout.
  const fakeDev = new WS('ws://127.0.0.1:8099/device');
  await new Promise((resolve) => fakeDev.once('open', resolve));
  fakeDev.send(JSON.stringify({ type: 'hello', deviceId: 'sim-2', token: 'dev-device' }));
  await sleep(200);
  fakeDev.send(JSON.stringify({ type: 'enroll_params', server: '1.2.3.4', key: 'thekey', password: 'thepass', deviceId: 'sim-2', commandId: 'cmd-xyz' }));
  await sleep(200);
  const relayChunks: string[] = [];
  fakeDev.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'relay_data') { relayChunks.push(m.data); fakeDev.send(JSON.stringify({ type: 'relay_ack' })); }
  });
  fakeDev.send(JSON.stringify({ type: 'relay_ready' }));
  await sleep(500);
  assert.ok(relayChunks.length > 0, 'server must push relay_data frames after relay_ready');
  const payload = Buffer.concat(relayChunks.map((c) => Buffer.from(c, 'base64')));
  const loaderEnd = payload.indexOf(0x0a); // the loader line is unframed, newline-terminated
  const loader = payload.subarray(0, loaderEnd).toString('utf8');
  assert.ok(loader.includes('$s.Read(') && loader.includes('powershell -File $sc'), 'loader line must be sent first, unframed');
  let off = loaderEnd + 1;
  const scriptLen = payload.readUInt32BE(off); off += 4;
  const script = payload.subarray(off, off + scriptLen).toString('utf8'); off += scriptLen;
  assert.ok(script.includes("key = 'thekey'") && script.includes("'thepass'"), 'rendered script must contain the pushed values');
  const installerLen = payload.readUInt32BE(off); off += 4;
  const installer = payload.subarray(off, off + installerLen);
  assert.ok(installer.equals(installerBytes), 'installer bytes must be relayed in full and unmodified');

  // shell_exec: the owner sends a shell_exec command to this device; the fake target acks it as
  // "shell_sent" (not "hid_sent") and streams back shell_output frames in two chunks - exercises the
  // ack passthrough fix (shell_sent used to collapse to "rejected") and the shell_output
  // accumulation/retrieval endpoint, not just the wire format.
  fakeDev.send(JSON.stringify({ type: 'state', armed: true }));
  await sleep(100);
  const base2 = 'http://127.0.0.1:8099/api/v1/devices/sim-2';
  const call2 = (path: string, body?: object) =>
    fetch(base2 + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer dev-owner', ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  fakeDev.once('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type !== 'command' || m.action !== 'shell_exec') return;
    fakeDev.send(JSON.stringify({ type: 'ack', commandId: m.commandId, state: 'shell_sent' }));
    fakeDev.send(JSON.stringify({ type: 'shell_output', commandId: m.commandId, data: Buffer.from('hel').toString('base64'), done: false }));
    fakeDev.send(JSON.stringify({ type: 'shell_output', commandId: m.commandId, data: Buffer.from('lo').toString('base64'), done: true }));
  });
  const shellCmdId = `shell-${Date.now()}`;
  const shellResp = await call2('/commands', { v: 1, commandId: shellCmdId, seq: Date.now(), expiresAt: Date.now() + 5000, action: 'shell_exec', args: { cmd: 'echo hello' } });
  assert.deepEqual(await shellResp.json(), { commandId: shellCmdId, state: 'shell_sent' }, 'shell_exec ack state must pass through, not collapse to rejected');
  await sleep(200);
  assert.deepEqual(await (await call2(`/shell_output?commandId=${shellCmdId}`)).json(), { text: 'hello', done: true }, 'shell_output chunks must accumulate and be retrievable');
  fakeDev.close();

  sim.stdin!.write('d'); await sleep(300);
  assert.equal((await call('/commands', cmd('press_key'))).status, 409, 'disarmed again must reject');
  console.log('smoke OK');
} finally { sim.kill(); server.kill(); }
