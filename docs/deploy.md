# Deployed: botboard.internethounds.com

Shared AWS host 54.146.59.138 (Ubuntu 22.04, user `ubuntu`), behind Cloudflare. It also runs unrelated production sites; botboard only adds the pieces below.

| Piece | Where |
|---|---|
| Node 24 (isolated) | `/opt/botboard/node` |
| Server code | `/opt/botboard/server` (copied from `server/`; `npm ci --omit=dev`) |
| Tokens | `/etc/botboard.env` (root, mode 600): `OWNER_TOKEN`, `DEVICE_TOKEN`, `PORT=8899` |
| Service | `systemd: botboard.service` (user ubuntu, sandboxed, listens on 127.0.0.1:8899) |
| nginx | `/etc/nginx/sites-available/botboard` (+ symlink in sites-enabled): 443 proxies `/api/` and `/device`, everything else 404 |
| Origin TLS | self-signed in `/etc/ssl/botboard/` (same approach as aiarmsrace); Cloudflare terminates public TLS |

Owner token for the control program is saved locally in `.botboard-owner-token` (git-ignored).

## Use
```powershell
$env:BOTBOARD_TOKEN = (Get-Content .botboard-owner-token).Trim()
node control\ctl.ts status
```

## Update the server
```powershell
scp -i <key> server\server.ts ubuntu@54.146.59.138:/opt/botboard/server/
ssh -i <key> ubuntu@54.146.59.138 "sudo systemctl restart botboard"
```

## Known gaps
- One static owner token, no leases, no rate limiting, in-memory state, no mTLS.
- Origin certificate is self-signed (Cloudflare "Full", not "Full (strict)").
- Cloudflare drops idle WebSockets after about 100 s; the device client must send periodic pings (not built).
- The real board has no Wi-Fi/WebSocket client yet; only the simulator can connect.
