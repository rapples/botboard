// Spawns server + simulator on port 8099 and checks the safety rules end to end.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const env = { ...process.env, PORT: '8099', SERVER_WS: 'ws://127.0.0.1:8099/device' };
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
  assert.deepEqual(await (await call('/status')).json(), { connected: true, armed: false, lastSeq: 0, link: null, ssid: null, rssi: null });
  assert.equal((await call('/status', undefined, 'wrong')).status, 401);
  const page = await fetch('http://127.0.0.1:8099/');
  assert.ok(page.status === 200 && (await page.text()).includes('Botboard Console'), 'console page must load');
  assert.equal((await call('/commands', cmd('type_text', { text: 'hi' }))).status, 409, 'disarmed must reject');
  sim.stdin!.write('a'); await sleep(300);
  const ok = await call('/commands', cmd('type_text', { text: 'hi' }));
  assert.deepEqual(await ok.json(), { commandId: `c${seq}`, state: 'hid_sent' });
  assert.equal((await call('/commands', { ...cmd('press_key'), seq: 1 })).status, 409, 'stale seq must reject');
  assert.equal((await call('/commands', cmd('type_text', { text: 'é' }))).status, 400, 'non-ASCII must reject');
  assert.equal((await call('/commands', { ...cmd('press_key'), expiresAt: 1 })).status, 400, 'expired must reject');
  sim.stdin!.write('d'); await sleep(300);
  assert.equal((await call('/commands', cmd('press_key'))).status, 409, 'disarmed again must reject');
  console.log('smoke OK');
} finally { sim.kill(); server.kill(); }
