# Phase 0: HID bench test

Board: ESP32-S3-WROOM-1 N16R8 (QFN56 rev v0.2, 16MB flash, 8MB PSRAM), MAC 1c:db:d4:45:80:f0.
Toolchain: ESP-IDF v5.5.6 at `C:\esp\esp-idf`.

## Ports (verified on the board)
- UART / flash / logs: CH343, VID 1A86 PID 55D3 (COM6 on this PC; the number can change).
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

## Run
Boots DISARMED. Send single letters on the UART console (115200):
`a` arm, `d` disarm + release all, `x` type x, `m` mouse +10px, `n` Win+R, notepad, Enter.
Input commands are ignored while disarmed.

## Validated
- Enumerates as HID keyboard + mouse; disarmed board ignores `n`; armed `n` opens Notepad via Win+R (confirmed by user).

## Not validated
- Original firmware backup is only the first 4MB (`backups/flash_first_4MB.bin`, git-ignored); the old data ended near 2MB, the rest was never read.
- Testing was on the dev PC, not a spare target.
