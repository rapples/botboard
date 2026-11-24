# Phase 0/1: HID bench test + Wi-Fi + cloud link

Board: ESP32-S3-WROOM-1 N16R8 (QFN56 rev v0.2, 16MB flash, 8MB PSRAM), MAC 1c:db:d4:45:80:f0, device id `board-1cdbd44580f0`.
Toolchain: ESP-IDF v5.5.6 at `C:\esp\esp-idf`.

## Ports (verified on the board)
- UART / flash / logs / serial setup: CH343, VID 1A86 PID 55D3 (COM6 on this PC; the number can change).
- Native USB / HID: VID 303A PID 4002, serial BB0001 (COM number varies; find by VID/PID).

## Build
```powershell
. C:\esp\esp-idf\export.ps1
cd firmware
idf.py set-target esp32s3   # first time only
idf.py build
```

## Flash (UART port; 230400 baud, 921600 corrupted reads/writes here)
```powershell
python -m esptool --chip esp32s3 --port COM6 -b 230400 --before default_reset --after hard_reset write_flash --flash_mode dio --flash_size 16MB --flash_freq 80m 0x0 build\bootloader\bootloader.bin 0x8000 build\partition_table\partition-table.bin 0x10000 build\botboard_hid.bin
```

## Setup over USB serial (JSON lines, 115200 baud) — or use the console page's "Setup (USB)" section
```
{"cmd":"info"}                      -> device id, armed, saved ssid, online, token present, cloud connected
{"cmd":"scan"}                      -> nearby 2.4GHz networks with signal strength
{"cmd":"wifi","ssid":"..","pass":".."}  -> join; password only ever goes to the board, never to the server
{"cmd":"token","value":"<48-char device token>"}  -> saved to NVS; board then opens the cloud link
```
Wi-Fi is only committed to flash once the network actually hands out an IP; a bad password or failed join leaves any previously saved network in place. Bench letters (`a` arm, `d` disarm, `x` type x, `m` mouse +10px, `n` Win+R notepad) still work the same as before, and are ignored while disarmed.

## Cloud link
Once Wi-Fi is up and a device token is saved, the board opens `wss://botboard.internethounds.com/device` (TLS on 443, so it looks like ordinary HTTPS to networks that only allow web ports) and sends `type":"hello"` with its device id and token. It pings every 25s to stay under Cloudflare's ~100s idle timeout. Losing that link disarms the board and releases all input, the same as a local disarm.

## Validated
- Enumerates as HID keyboard + mouse; disarmed board ignores input; armed `n` opens Notepad via Win+R (confirmed by user, phase 0).
- `info` and `scan` over serial return real device id and real nearby networks (phase 1, this PC).
- Firmware builds and flashes with the Wi-Fi + WebSocket client added; server's smoke test (including the console page) passes.

## Not validated
- Joining real Wi-Fi and the board reaching the cloud end to end — needs the owner to enter their Wi-Fi password via the console's Setup section (the password must never be typed into a shared session).
- press_key / move_mouse / click_mouse / scroll_mouse from the cloud — only type_text and release_all were exercised against the simulator so far; the board-side mapping is new and untested on real hardware.
- Original firmware backup is only the first 4MB (`backups/flash_first_4MB.bin`, git-ignored); the old data ended near 2MB, the rest was never read.
