# botboard-shell.ps1 - Target-side agent for the botboard redirector.
# Installed on the Windows machine by the auto-install sequence or enroll_remote.
# Communicates over the WinUSB vendor interface (VID 0x303A, PID 0x4002, interface 3).
#
# Protocol:
#   Receives:  {"type":"shell_exec","commandId":"...","cmd":"..."}
#   Sends back: {"type":"shell_output","commandId":"...","data":"<base64>","done":false}
#               ... (multiple chunks) ...
#               {"type":"shell_output","commandId":"...","data":"<base64>","done":true}
#
# The agent opens the WinUSB interface by GUID, reads JSON-line commands, runs
# each via PowerShell, captures stdout+stderr, base64-encodes and streams back.

$ErrorActionPreference = "Stop"

# WinUSB interface GUID and bulk endpoints from main.c.
$WinUsbGuid = "{C2B3789A-4D1B-4E2F-9C6A-123456789ABC}"
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class BotboardWinUsb : IDisposable {
    private const uint DigcfPresent = 0x02;
    private const uint DigcfDeviceInterface = 0x10;
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint OpenExisting = 3;
    private const uint FileFlagOverlapped = 0x40000000; // required by WinUsb_Initialize - without it, it fails with ERROR_INVALID_HANDLE
    private const byte EndpointOut = 0x02;
    private const byte EndpointIn = 0x82;

    private SafeFileHandle file;
    private IntPtr usb;
    private readonly List<byte> pending = new List<byte>();
    private readonly IntPtr readEvent;
    private readonly IntPtr writeEvent;

    [StructLayout(LayoutKind.Sequential)]
    private struct DeviceInterfaceData {
        public int cbSize;
        public Guid InterfaceClassGuid;
        public int Flags;
        public IntPtr Reserved;
    }

    // OVERLAPPED's layout, with only hEvent actually used - offset fields don't apply to a pipe.
    [StructLayout(LayoutKind.Sequential)]
    private struct Overlapped {
        public IntPtr Internal, InternalHigh, OffsetLow, hEvent;
    }

    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr hwndParent, uint flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiEnumDeviceInterfaces(IntPtr deviceInfoSet, IntPtr deviceInfoData, ref Guid interfaceClassGuid, uint memberIndex, ref DeviceInterfaceData deviceInterfaceData);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr deviceInfoSet, ref DeviceInterfaceData deviceInterfaceData, IntPtr detailData, uint detailDataSize, out uint requiredSize, IntPtr deviceInfoData);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiDestroyDeviceInfoList(IntPtr deviceInfoSet);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes, uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateEvent(IntPtr securityAttributes, bool manualReset, bool initialState, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetOverlappedResult(SafeFileHandle handle, ref Overlapped overlapped, out uint bytesTransferred, bool wait);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_Initialize(SafeFileHandle deviceHandle, out IntPtr interfaceHandle);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_Free(IntPtr interfaceHandle);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_ReadPipe(IntPtr interfaceHandle, byte pipeId, byte[] buffer, uint bufferLength, out uint lengthTransferred, ref Overlapped overlapped);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_WritePipe(IntPtr interfaceHandle, byte pipeId, byte[] buffer, uint bufferLength, out uint lengthTransferred, ref Overlapped overlapped);
    [DllImport("winusb.dll", SetLastError = true)]
    private static extern bool WinUsb_ResetPipe(IntPtr interfaceHandle, byte pipeId);

    public string DevicePath { get; private set; }

    private BotboardWinUsb(string path) {
        DevicePath = path;
        file = CreateFile(path, GenericRead | GenericWrite, 3, IntPtr.Zero, OpenExisting, FileFlagOverlapped, IntPtr.Zero);
        if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not open the botboard WinUSB interface");
        if (!WinUsb_Initialize(file, out usb)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not initialize the botboard WinUSB interface");
        readEvent = CreateEvent(IntPtr.Zero, false, false, null); // auto-reset, matching Microsoft's own WinUsb examples
        if (readEvent == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create the WinUSB read event");
        writeEvent = CreateEvent(IntPtr.Zero, false, false, null); // auto-reset, matching Microsoft's own WinUsb examples
        if (writeEvent == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create the WinUSB write event");
    }

    private static string FindDevicePath(Guid guid) {
        IntPtr set = SetupDiGetClassDevs(ref guid, IntPtr.Zero, IntPtr.Zero, DigcfPresent | DigcfDeviceInterface);
        if (set == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not enumerate WinUSB interfaces");
        try {
            DeviceInterfaceData data = new DeviceInterfaceData();
            data.cbSize = Marshal.SizeOf(typeof(DeviceInterfaceData));
            if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref guid, 0, ref data))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not enumerate the botboard WinUSB interface");
            uint required;
            SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
            IntPtr detail = Marshal.AllocHGlobal((int)required);
            try {
                Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
                if (!SetupDiGetDeviceInterfaceDetail(set, ref data, detail, required, out required, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not read the botboard WinUSB device path");
                return Marshal.PtrToStringUni(IntPtr.Add(detail, 4));
            } finally {
                Marshal.FreeHGlobal(detail);
            }
        } finally {
            SetupDiDestroyDeviceInfoList(set);
        }
    }

    public static BotboardWinUsb Open(string guid) {
        return new BotboardWinUsb(FindDevicePath(new Guid(guid)));
    }

    // Blocks until a full line arrives - this agent has nothing else to do between commands, so
    // there's no reason to time out and retry. The handle is opened with FILE_FLAG_OVERLAPPED
    // (required by WinUsb_Initialize), and on an overlapped handle, passing a NULL OVERLAPPED to
    // WinUsb_ReadPipe is unsupported - confirmed live: it sometimes failed outright, sometimes
    // hung forever even after data had actually arrived. A real OVERLAPPED (with its own event),
    // waited on via GetOverlappedResult, is the documented way to do this and is reliable.
    public string ReadLine() {
        byte[] buffer = new byte[256];
        while (true) {
            int newline = pending.IndexOf((byte)'\n');
            if (newline >= 0) {
                byte[] line = pending.GetRange(0, newline).ToArray();
                pending.RemoveRange(0, newline + 1);
                int length = line.Length;
                if (length > 0 && line[length - 1] == '\r') length--;
                return Encoding.UTF8.GetString(line, 0, length);
            }
            uint read;
            Overlapped ov = new Overlapped();
            ov.hEvent = readEvent;
            bool ok = WinUsb_ReadPipe(usb, EndpointIn, buffer, (uint)buffer.Length, out read, ref ov);
            int readErr = ok ? 0 : Marshal.GetLastWin32Error();
            if (!ok && readErr == 997 /* ERROR_IO_PENDING */) {
                ok = GetOverlappedResult(file, ref ov, out read, true);
                readErr = ok ? 0 : Marshal.GetLastWin32Error();
            }
            if (!ok) {
                Console.WriteLine("WinUSB read error " + readErr + " - resetting pipe and retrying");
                WinUsb_ResetPipe(usb, EndpointIn);
                System.Threading.Thread.Sleep(200);
                continue;
            }
            for (int i = 0; i < read; i++) pending.Add(buffer[i]);
        }
    }

    // Writes in <=64-byte pieces (matching the firmware's CFG_TUD_VENDOR_RX_BUFSIZE), waiting for
    // the firmware's own ack line (see vendor_command_task in main.c) after each one before sending
    // the next, rather than trusting raw USB timing for pacing - the same reasoning as the CDC
    // relay's per-chunk ACK (see enroll_remote in main.c). The actual bug chased down live while
    // building this was a firmware-side double free in the shell_output forwarding path (fixed in
    // main.c), which looked for a long time like a host-side pipe-pacing problem; this chunk+ack
    // pacing is kept as cheap, proven-safe insurance now that it's confirmed working end to end.
    public void WriteLine(string text) {
        byte[] bytes = Encoding.UTF8.GetBytes(text + "\n");
        int offset = 0;
        while (offset < bytes.Length) {
            int chunkLen = Math.Min(64, bytes.Length - offset);
            byte[] remaining = new byte[chunkLen];
            Buffer.BlockCopy(bytes, offset, remaining, 0, chunkLen);
            uint written;
            Overlapped ov = new Overlapped();
            ov.hEvent = writeEvent;
            bool ok = WinUsb_WritePipe(usb, EndpointOut, remaining, (uint)remaining.Length, out written, ref ov);
            if (!ok) {
                int err = Marshal.GetLastWin32Error();
                if (err == 997 /* ERROR_IO_PENDING */) ok = GetOverlappedResult(file, ref ov, out written, true);
                if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), "WinUSB write failed");
            }
            if (written == 0) throw new InvalidOperationException("WinUSB write completed without sending data");
            offset += (int)written;
            ReadLine(); // wait for the firmware's ack of this chunk before sending the next
        }
        WinUsb_ResetPipe(usb, EndpointIn); // clears any halt condition before the next blocking read
    }

    public void Dispose() {
        if (readEvent != IntPtr.Zero) CloseHandle(readEvent);
        if (writeEvent != IntPtr.Zero) CloseHandle(writeEvent);
        if (usb != IntPtr.Zero) {
            WinUsb_Free(usb);
            usb = IntPtr.Zero;
        }
        if (file != null) {
            file.Dispose();
            file = null;
        }
    }
}
"@ -ErrorAction SilentlyContinue

function Main {
    Write-Host "botboard-shell agent starting..."
    try {
        $targetPort = [BotboardWinUsb]::Open($WinUsbGuid)
    } catch {
        Write-Host "ERROR: botboard WinUSB interface not found: $_"
        exit 1
    }
    Write-Host "Found botboard WinUSB interface"
    Write-Host "Listening for shell_exec commands..."
    
    while ($true) {
        try {
            $line = $targetPort.ReadLine()
            if (-not $line -or $line.Length -eq 0) { continue }
            
            # Skip non-JSON lines
            if ($line[0] -ne '{') { continue }

            # A regex-based field extraction here used to break on any embedded double-quote in
            # cmd (e.g. powershell -c "...") - confirmed live: cJSON escapes it to \" on the wire,
            # but [^"]+ doesn't know that and stops capturing at that literal " anyway, silently
            # truncating the command. ConvertFrom-Json handles JSON escaping correctly.
            $msg = $null
            try { $msg = $line | ConvertFrom-Json } catch { continue }
            if ($msg.type -eq 'shell_exec') {
                $cmdId = if ($msg.commandId) { $msg.commandId } else { "unknown" }
                $cmd = if ($msg.cmd) { $msg.cmd } else { "" }
                
                if ($cmd.Length -eq 0) {
                    $targetPort.WriteLine('{"type":"shell_output","commandId":"' + $cmdId + '","data":"","done":true}')
                    continue
                }
                
                Write-Host "Executing: $cmd"
                
                # Run the command and capture output
                try {
                    # -EncodedCommand (base64 of the UTF-16LE text), not -Command $cmd: confirmed
                    # live that -Command re-serializes $cmd into the child process's command line,
                    # which mangles any quoting/variable syntax $cmd itself contains (e.g. ran
                    # 'echo "hello world"' as two separate statements instead of one echo call).
                    # Encoding sidesteps that re-parsing entirely - the child decodes the exact
                    # original text with no shell-level quoting involved at all.
                    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($cmd))
                    $output = & powershell -NoProfile -NonInteractive -EncodedCommand $encoded 2>&1 | Out-String
                } catch {
                    $output = $_.Exception.Message
                }
                
                # Base64 encode and send back in chunks
                $bytes = [System.Text.Encoding]::UTF8.GetBytes($output)
                $b64 = [Convert]::ToBase64String($bytes)
                
                # Send in ~3KB chunks to avoid overwhelming the USB buffer
                $chunkSize = 3072
                for ($i = 0; $i -lt $b64.Length; $i += $chunkSize) {
                    $end = [Math]::Min($i + $chunkSize, $b64.Length)
                    $chunk = $b64.Substring($i, $end - $i)
                    $isDone = ($end -ge $b64.Length)
                    
                    $doneStr = if ($isDone) { 'true' } else { 'false' } # legacy powershell.exe (5.1) has no ?: ternary
                    $frame = '{"type":"shell_output","commandId":"' + $cmdId + '","data":"' + $chunk + '","done":' + $doneStr + '}'
                    $targetPort.WriteLine($frame)
                    
                    # Small delay between chunks to let USB drain
                    if (-not $isDone) { Start-Sleep -Milliseconds 10 }
                }
                
                Write-Host "Done: $cmdId"
                Start-Sleep -Milliseconds 100 # let the device settle after the OUT transfer before the next IN read
            }
        } catch {
            Write-Host "Error: $_"
            Start-Sleep -Milliseconds 500
        }
    }
    $targetPort.Dispose()
}

Main