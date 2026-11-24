// Dev server: REST command path + device WebSocket. Local-only (binds 127.0.0.1, plain ws).
// shortcut: static dev tokens, no leases, no TLS/mTLS, in-memory state; replace with OIDC + per-device mTLS + leases before leaving localhost.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';

const OWNER = process.env.OWNER_TOKEN ?? 'dev-owner';
const DEVICE = process.env.DEVICE_TOKEN ?? 'dev-device';
const PORT = Number(process.env.PORT ?? 8080);
const ACTIONS = new Set(['press_key', 'type_text', 'move_mouse', 'click_mouse', 'scroll_mouse', 'release_all', 'open_notepad', 'run', 'set_speed']);
const MAX_BODY = 16384; // headroom for a 4000-char text field JSON-escaped worst case (e.g. all quotes)
const ACK_TIMEOUT_MS = 20000; // the board types at ~80ms/char; covers a few hundred characters

type Dev = { ws: WebSocket; armed: boolean; lastSeq: number; pending: Map<string, (state: string) => void>; link?: string; ssid?: string; rssi?: number };
const devices = new Map<string, Dev>();

const audit = (o: object) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); // never log args/text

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
  const m =req.url?.match(/^\/api\/v1\/devices\/([\w-]{1,64})\/(status|commands)$/);
  if (!m) return send(res, 404, { error: 'not found' });
  if (req.headers.authorization !== `Bearer ${OWNER}`) return send(res, 401, { error: 'unauthorized' });
  const [, id, route] = m;
  const dev = devices.get(id);

  if (route === 'status' && req.method === 'GET')
    return send(res, 200, { connected: !!dev, armed: dev?.armed ?? false, lastSeq: dev?.lastSeq ?? 0,
      link: dev?.link ?? null, ssid: dev?.ssid ?? null, rssi: dev?.rssi ?? null });
  if (route !== 'commands' || req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });

  let cmd: any;
  try { cmd = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'invalid json' }); }
  const bad = validate(cmd);
  if (bad) return send(res, 400, { error: bad });
  if (!dev) return send(res, 409, { error: 'device offline' });
  if (!dev.armed && cmd.action !== 'release_all') { audit({ device: id, action: cmd.action, outcome: 'rejected_disarmed' }); return send(res, 409, { error: 'device disarmed' }); }
  if (cmd.seq <= dev.lastSeq) { audit({ device: id, action: cmd.action, outcome: 'rejected_stale_seq' }); return send(res, 409, { error: 'stale or duplicate seq' }); }
  dev.lastSeq = cmd.seq;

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
      devices.set(id!, { ws, armed: false, lastSeq: 0, pending: new Map() }); // always start disarmed
      return audit({ device: id, event: 'connected' });
    }
    const dev = devices.get(id);
    if (!dev || dev.ws !== ws) return;
    if (msg.type === 'state') {
      dev.armed = msg.armed === true;
      if (typeof msg.link === 'string') dev.link = msg.link;
      if (typeof msg.ssid === 'string') dev.ssid = msg.ssid;
      if (typeof msg.rssi === 'number') dev.rssi = msg.rssi;
      audit({ device: id, event: 'armed', armed: dev.armed });
    }
    if (msg.type === 'ack') dev.pending.get(msg.commandId)?.(msg.state === 'hid_sent' ? 'hid_sent' : 'rejected');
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
