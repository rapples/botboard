# Reference copy of the fixed, static command enroll_remote types into the Win+R box (see main.c).
# Kept to 252 characters on purpose, under Windows' ~260-char Run-box limit (confirmed live by
# typing a plain digit string into the Run box directly and counting how many characters it
# actually accepted - 259). Runs under "powershell -NoExit" so the window stays open for the
# operator to read/copy instead of vanishing the instant it errors or finishes.
#
# Opens the newest serial port (shortcut: trusts GetPortNames()'s own order rather than sorting by
# COM number - usually but not guaranteed numeric; upgrade to a VID/PID WMI lookup, spending the
# extra length budget on it, if a target machine ever actually needs that), signals READY, reads
# lines until one isn't JSON, and runs it. That line is relay-loader.ps1 (see that file) - everything
# else (reading the install script and the installer, saving them, running the script) lives there
# instead, since it's relayed rather than typed and its length doesn't matter.
$T = [IO.Ports.SerialPort]
$p = ($T::GetPortNames())[-1]
$s = $T::new($p, 115200)
# Confirmed live: .NET's SerialPort leaves DTR deasserted by default, so the board's
# tud_cdc_connected() never flips true and this whole exchange reads nothing, forever, even though
# the port genuinely opened - it just looks identical to the board not being there at all.
$s.DtrEnable = $true
# 300s, not a shorter value: the installer alone is tens of MB, relayed in small chunks through
# ws -> board -> CDC, and a real gap anywhere in that chain (between messages, not just within one
# write) past 20s was confirmed live to blow past a shorter timeout and crash the loader before the
# installer's bytes ever finished arriving.
$s.ReadTimeout = 300000
$s.Open()
$s.WriteLine('READY')
do {
    # NOT $s.ReadLine() - confirmed live that mixing .NET SerialPort's text-mode ReadLine() with the
    # binary Read() calls the loader uses afterward corrupts the stream: ReadLine() decodes through
    # its own internal text buffer, which can silently absorb bytes past the newline that Read()
    # never sees again. Reading one byte at a time via ReadByte() stays entirely in binary mode.
    $t = ''
    while (($b = $s.ReadByte()) -ne 10) { $t += [char]$b }
    # Skip any line starting with '{': cdc_command_task announces its own unrelated
    # {"type":"hello","channel":"cdc"} status line the instant this same DTR-assert makes
    # tud_cdc_connected() go true - confirmed live, it wins the race onto this console before the
    # loader does, since it fires immediately while the loader only arrives after the board sees our
    # READY. The loader (PowerShell source) never starts with '{'; any status/ack JSON always does.
} while ($t[0] -eq '{')
Invoke-Expression $t
