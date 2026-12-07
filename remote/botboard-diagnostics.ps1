# botboard-diagnostics.ps1
# Windows PowerShell 5.1
#
# Request:  {"type":"diagnostic_request","commandId":"42","operation":"disk_space"}
# Response: {"type":"shell_output","commandId":"42","data":"...","done":true}
# Join the response data fields in order, then Base64-decode as UTF-8.

[CmdletBinding()]
param(
    [ValidatePattern('\ACOM[1-9][0-9]*\z')]
    [string]$PortName
)

$ErrorActionPreference = 'Stop'

if (-not $PortName) {
    $ports = @(
        Get-CimInstance -ClassName Win32_SerialPort |
            Where-Object {
                $_.PNPDeviceID -match '^USB\\VID_303A&PID_4002&MI_01\\' -and
                $_.DeviceID -match '\ACOM[1-9][0-9]*\z'
            } |
            Select-Object -ExpandProperty DeviceID -Unique
    )

    if ($ports.Count -eq 0) {
        throw 'Botboard CDC port not found. Expected USB\VID_303A&PID_4002&MI_01.'
    }

    if ($ports.Count -gt 1) {
        throw "Multiple Botboard CDC ports found ($($ports -join ', ')). Select one with -PortName."
    }

    $PortName = $ports[0]
}

$utf8 = [System.Text.UTF8Encoding]::new($false, $true)

function Invoke-BotboardDiagnostic {
    param([string]$Operation)

    switch -CaseSensitive ($Operation) {
        'disk_space' {
            Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType = 3' |
                Select-Object DeviceID, Size, FreeSpace |
                Format-Table -AutoSize |
                Out-String -Width 160
        }
        'network_config' {
            Get-NetIPConfiguration |
                Select-Object InterfaceAlias, IPv4Address, IPv4DefaultGateway, DNSServer |
                Format-List |
                Out-String -Width 160
        }
        'service_status' {
            Get-Service -Name Dhcp, Dnscache, EventLog -ErrorAction SilentlyContinue |
                Select-Object Name, Status |
                Format-Table -AutoSize |
                Out-String -Width 160
        }
        default {
            throw 'Unsupported diagnostic operation.'
        }
    }
}

function Send-BotboardOutput {
    param(
        [System.IO.Ports.SerialPort]$Port,
        [string]$CommandId,
        [AllowEmptyString()]
        [string]$OutputText
    )

    $encoded = [Convert]::ToBase64String($utf8.GetBytes($OutputText))
    $offset = 0

    do {
        $length = [Math]::Min(3072, $encoded.Length - $offset)
        $chunk = $encoded.Substring($offset, $length)
        $offset += $length
        $done = $offset -eq $encoded.Length

        $frame = [ordered]@{
            type      = 'shell_output'
            commandId = $CommandId
            data      = $chunk
            done      = $done
        } | ConvertTo-Json -Compress

        $bytes = $utf8.GetBytes($frame + "`n")
        $Port.Write($bytes, 0, $bytes.Length)
    } until ($done)
}

$port = [System.IO.Ports.SerialPort]::new($PortName, 115200)
$port.DtrEnable = $true
$port.ReadTimeout = 500
$port.WriteTimeout = 2000

$buffer = [System.IO.MemoryStream]::new()
$discardFrame = $false

try {
    $port.Open()
    Write-Host "Listening for diagnostic requests on $PortName."

    while ($true) {
        try {
            $value = $port.ReadByte()
        } catch [System.TimeoutException] {
            continue
        }

        if ($value -ne 10 -and $value -ne 13) {
            if ($buffer.Length -ge 4096) {
                $discardFrame = $true
            }
            if (-not $discardFrame) {
                $buffer.WriteByte([byte]$value)
            }
            continue
        }

        $rawFrame = $buffer.ToArray()
        $buffer.SetLength(0)

        if ($discardFrame) {
            $discardFrame = $false
            continue
        }
        if ($rawFrame.Length -eq 0) {
            continue
        }

        try {
            $request = ConvertFrom-Json -InputObject ($utf8.GetString($rawFrame))
        } catch {
            Write-Warning 'Discarded malformed request.'
            continue
        }

        if ($request -isnot [pscustomobject] -or
            $request.type -cne 'diagnostic_request' -or
            $request.commandId -isnot [string] -or
            $request.commandId -cnotmatch '\A[A-Za-z0-9._-]{1,64}\z') {
            continue
        }

        try {
            if ($request.operation -isnot [string]) {
                throw 'An operation name is required.'
            }
            $result = [string](Invoke-BotboardDiagnostic -Operation $request.operation)
        } catch {
            $result = 'ERROR: ' + $_.Exception.Message
        }

        if ($result.Length -gt 8192) {
            $cut = 8192
            if ([char]::IsHighSurrogate($result[$cut - 1])) {
                $cut--
            }
            $result = $result.Substring(0, $cut) + "`r`n[Output truncated]"
        }

        Send-BotboardOutput -Port $port -CommandId $request.commandId -OutputText $result
    }
} finally {
    $buffer.Dispose()
    $port.Dispose()
}
