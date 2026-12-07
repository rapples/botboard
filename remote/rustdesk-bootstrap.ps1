# Reference copy of the logic in server.ts's renderBootstrap() - what the board's enroll_remote
# action actually runs is server-rendered (with these parameters inlined as literals, not passed as
# CLI args) and delivered to the target as raw bytes over the CDC-ACM relay (see relay-client.ps1
# and enroll_remote in main.c), never served over HTTP. This file exists so the install/config steps
# can be reviewed without reading the server code; keep the two in sync.
#
# Verified end-to-end on real hardware (2026-11-24): install, config, and the /enrolled callback all
# completed against a live self-hosted hbbs/hbbr, under the earlier short-code/HTTP-fetch delivery
# mechanism this redesign replaces (the install/config/callback logic below is unchanged; only how
# the script and installer reach the target changed) - not yet re-verified against the new delivery.
#
# Verified against RustDesk's own docs (rustdesk.com/docs/en/self-host/): the port numbers, the
# --password/--get-id/--silent-install CLI flags, and the RustDesk2.toml field names
# (custom-rendezvous-server, key) are documented. NOT verified: the exact config file location for
# an unattended/service install (used here is the per-user path from the docs; a system/service
# account may use a different one - confirm on your own RustDesk version) and whether a service
# restart alone is enough to pick up the new config vs. needing a full reinstall-over.
param(
    [Parameter(Mandatory)] [string]$Server,
    [Parameter(Mandatory)] [string]$Key,
    [Parameter(Mandatory)] [string]$Password,
    [Parameter(Mandatory)] [string]$DeviceId,
    [Parameter(Mandatory)] [string]$CommandId,
    [Parameter(Mandatory)] [string]$Callback
)
$ErrorActionPreference = 'Stop'
# Legacy Windows PowerShell (powershell.exe, vs. pwsh) defaults to an older TLS version that
# silently failed the HTTPS callback below in testing - install/config both completed, but the
# callback never arrived until sent manually under pwsh (TLS 1.2 by default).
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Send-Callback($remoteId, $ok, $detail) {
    try {
        Invoke-RestMethod -Uri $Callback -Method Post -ContentType 'application/json' -Body (
            @{ commandId = $CommandId; remoteId = $remoteId; ok = $ok; detail = $detail } | ConvertTo-Json
        ) | Out-Null
    } catch { } # best-effort: if this fails, the operator just won't see it on the console
}

try {
    # Written here moments ago by relay-client.ps1's own serial read, straight from the operator's
    # server disk - never downloaded over the network, so it never carries the Mark-of-the-Web that
    # used to trigger SmartScreen's "Windows protected your PC" prompt, which a headless, monitor-
    # less target could never click through (confirmed live, before this redesign made it moot: a
    # file that was never fetched over the network was never marked in the first place).
    $installer = Join-Path $env:TEMP 'rustdesk-setup.exe'
    if (-not (Test-Path $installer)) { throw "installer missing at $installer" }

    $rdExe = "$env:ProgramFiles\RustDesk\rustdesk.exe"
    if (-not (Test-Path $rdExe)) {
        Start-Process -FilePath $installer -ArgumentList '--silent-install' -Wait
        Start-Sleep -Seconds 5 # let the installer finish registering the service
    }
    if (-not (Test-Path $rdExe)) { throw "RustDesk did not install at $rdExe" }

    # Point this device at your own relay (hbbs on 21116, hbbr on 21117, auto-deduced from the same
    # host), not the public RustDesk network. Writing RustDesk2.toml directly, rather than guessing
    # the undocumented grammar of `rustdesk.exe --config <string>`.
    $configDir = Join-Path $env:APPDATA 'RustDesk\config'
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
    @"
rendezvous_server = '$Server'
nat_type = 1
serial = 0

[options]
custom-rendezvous-server = '$Server'
key = '$Key'
"@ | Set-Content -Path (Join-Path $configDir 'RustDesk2.toml') -Encoding ASCII
    Restart-Service -Name 'RustDesk' -ErrorAction SilentlyContinue

    # Documented CLI flags: sets the permanent/unattended-access password so no one has to approve
    # the connection locally, then reads back the ID this device registered under.
    & $rdExe --password $Password | Out-Null
    Start-Sleep -Seconds 3
    $remoteId = (& $rdExe --get-id).Trim()
    if (-not $remoteId) { throw 'could not read RustDesk ID after configuring' }

    Send-Callback $remoteId $true "enrolled device $DeviceId"
} catch {
    Send-Callback '' $false $_.Exception.Message
    throw
}
