# Reference copy of RELAY_LOADER_PS1 in server/server.ts - kept in sync with it. This is the one
# line relay-client.ps1's typed command reads and runs via Invoke-Expression; it runs in that same
# scope, so $s (the already-open serial port) is already in scope here too.
#
# Reads the two big, length-prefixed blobs behind it on the same port - a 4-byte big-endian length
# header followed by that many raw bytes, first the install script then the installer - saves them
# under %TEMP%, and runs the script. This is relayed over CDC-ACM rather than typed, so (unlike
# relay-client.ps1) its length is unconstrained.
#
# Flow control: a transfer this long (tens of MB, thousands of chunks) has a real chance of one
# transient hiccup somewhere in it - confirmed live, repeatedly, that a single lost/corrupted chunk
# permanently desyncs everything after it, since there was no way to tell "the receiver is gone"
# apart from "one chunk got lost". ReadN now reads in the SAME size pieces the server sends
# (RELAY_CHUNK_BYTES, currently 2048) and writes 'ACK' back after each one; the board forwards that
# as a relay_ack ws message (see cdc_command_task in main.c), and the server won't send the next
# chunk - or will retry the same one - until it sees that ACK. $ChunkSize here must match the
# server's RELAY_CHUNK_BYTES exactly, or an ACK stops meaning what the server thinks it means.
$ChunkSize = 2048
# The leading comma on each returned array forces PowerShell to output it as a single object -
# without it, a zero-length byte[] silently collapses to $null on return (confirmed live:
# WriteAllBytes then throws "Value cannot be null"), which a non-empty blob never hit. This only
# matters once something relays a blob that can legitimately be empty (e.g. the agent-install
# wrapper's unused second blob - see renderAgentInstall in server.ts).
function ReadExact($n) {
    $b = New-Object byte[] $n
    $o = 0
    while ($o -lt $n) { $o += $s.Read($b, $o, $n - $o) }
    ,$b
}
function ReadN($n) {
    $b = New-Object byte[] $n
    $o = 0
    while ($o -lt $n) {
        $take = [Math]::Min($ChunkSize, $n - $o)
        $piece = ReadExact $take
        [Array]::Copy($piece, 0, $b, $o, $take)
        $o += $take
        $s.WriteLine('ACK')
    }
    ,$b
}
function RB() {
    $h = ReadN 4
    $n = ($h[0] * 16777216) + ($h[1] * 65536) + ($h[2] * 256) + $h[3]
    ,(ReadN $n)
}
$sc = Join-Path $env:TEMP 'r.ps1'
$ins = Join-Path $env:TEMP 'rustdesk-setup.exe'
[IO.File]::WriteAllBytes($sc, (RB))
[IO.File]::WriteAllBytes($ins, (RB))
$s.Close()
powershell -File $sc
