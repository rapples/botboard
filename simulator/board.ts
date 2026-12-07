// Board simulator: acts like the firmware. Boots disarmed; stdin 'a' arms, 'd' disarms. SIM_ARMED=1 arms after hello (tests only).
const URL = process.env.SERVER_WS ?? 'ws://127.0.0.1:8080/device';
const ID = process.env.DEVICE_ID ?? 'sim-1';
const TOKEN = process.env.DEVICE_TOKEN ?? 'dev-device';
let armed = false;

const ws = new WebSocket(URL);
const state = () => ws.send(JSON.stringify({ type: 'state', armed }));
const setArmed = (v: boolean) => { armed = v; console.log(v ? 'ARMED' : 'disarmed (all input released)'); state(); };

ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'hello', deviceId: ID, token: TOKEN }));
  console.log(`sim ${ID} connected, DISARMED`);
  if (process.env.SIM_ARMED === '1') setArmed(true);
};
ws.onmessage = (e) => {
  const c = JSON.parse(String(e.data));
  if (c.type !== 'command') return;
  const ok = armed || c.action === 'release_all' || c.action === 'set_speed' || c.action === 'set_profile';
  console.log(`${ok ? 'HID' : 'REJECT'} ${c.action}${c.action === 'type_text' ? ` (${c.args.text.length} chars)` : ''}`);
  ws.send(JSON.stringify({ type: 'ack', commandId: c.commandId, state: ok ? 'hid_sent' : 'rejected' }));
};
// Cloudflare drops idle WebSockets after ~100 s; any frame counts, the server ignores unknown types.
setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'ping' })), 30_000);
ws.onclose =() => { console.log('closed'); process.exit(1); };
ws.onerror = () => { console.log('connect failed'); process.exit(1); };

process.stdin.on('data', (d) => { for (const ch of String(d)) { if (ch === 'a') setArmed(true); if (ch === 'd') setArmed(false); } });
