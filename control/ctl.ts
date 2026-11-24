// Control program: talks to the botboard cloud REST API.
//   node ctl.ts status
//   node ctl.ts type "hello world"
//   node ctl.ts send <action> ['{"json":"args"}']     e.g. send press_key '{"key":"enter"}'
//   node ctl.ts release
// Env: BOTBOARD_TOKEN (required), BOTBOARD_URL (default https://botboard.internethounds.com), BOTBOARD_DEVICE (default sim-1)
const URL_BASE = (process.env.BOTBOARD_URL ?? 'https://botboard.internethounds.com').replace(/\/$/, '');
const DEVICE = process.env.BOTBOARD_DEVICE ?? 'sim-1';
const TOKEN = process.env.BOTBOARD_TOKEN;
if (!TOKEN) { console.error('set BOTBOARD_TOKEN'); process.exit(2); }

async function call(path: string, body?: object) {
  const res = await fetch(`${URL_BASE}/api/v1/devices/${DEVICE}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${TOKEN}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  console.log(res.status, await res.text());
  if (!res.ok) process.exitCode = 1;
}

// seq is wall-clock ms so it keeps rising across runs; the server rejects anything not newer.
const send = (action: string, args?: object) =>
  call('commands', { v: 1, commandId: crypto.randomUUID(), seq: Date.now(), expiresAt: Date.now() + 5000, action, args });

const [cmd, a, b] = process.argv.slice(2);
if (cmd === 'status') await call('status');
else if (cmd === 'type' && a !== undefined) await send('type_text', { text: a });
else if (cmd === 'release') await send('release_all');
else if (cmd === 'send' && a) await send(a, b ? JSON.parse(b) : undefined);
else { console.error('usage: status | type <text> | release | send <action> [json-args]'); process.exit(2); }
