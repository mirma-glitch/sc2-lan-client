using System;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

[assembly: AssemblyTitle("SC2 LAN Guest Input Unlock")]
[assembly: AssemblyDescription("One-shot offline s2clientprotocol helper restoring native 3D world input on SC2 LAN Guests")]
[assembly: AssemblyProduct("SC2 LAN Client")]
[assembly: AssemblyCompany("SC2 LAN Client Open Source")]
[assembly: AssemblyCopyright("MIT License")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace SC2Lan {
    /// <summary>
    /// One-shot Win32 helper that unlocks native 3D world-space mouse input
    /// on a Guest SC2_x64.exe process launched in offline s2clientprotocol LAN mode (-listen).
    ///
    /// Pure data-only .data (PAGE_READWRITE) atomic update (<0.2ms NtSuspendProcess):
    /// 1. Clears bit 10 (0x0400) in both copies of the world-input lock flag
    ///    (0x0405604C + 0x03B6ECB0) -> unlocks all 4 CWorldPanel mouse/drag gates.
    /// 2. Sets bit 6 (0x0040) in both copies of the human-command authorization flag
    ///    (0x03B6ECBC + 0x04056048) -> matches Host's 0x00B4DA30(1) state so 0x002D3262
    ///    (0x19CF / Unknown System Error 480098739) never triggers on Guest clicks/commands.
    /// </summary>
    internal static class GuestInputUnlock {
        // Exit codes:
        // 0 = Success (unlocked, already unlocked, or dry-run verified)
        // 1 = Safety check failed (bad args, not SC2_x64.exe, or missing -listen)
        // 2 = Unsupported runtime slot / build mismatch (sw != expectedSlot)
        // 3 = Shadow/primary invariant mismatch
        // 5 = Win32 memory API error

        private const uint PROCESS_VM_READ = 0x0010;
        private const uint PROCESS_VM_WRITE = 0x0020;
        private const uint PROCESS_QUERY_INFORMATION = 0x0400;
        private const uint PROCESS_SUSPEND_RESUME = 0x0800;
        private const uint LIST_MODULES_ALL = 0x03;

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_BASIC_INFORMATION {
            public IntPtr ExitStatus;
            public IntPtr PebBaseAddress;
            public IntPtr AffinityMask;
            public IntPtr BasePriority;
            public IntPtr UniqueProcessId;
            public IntPtr InheritedFromUniqueProcessId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ReadProcessMemory(
            IntPtr hProcess, IntPtr lpBaseAddress, byte[] lpBuffer, UIntPtr nSize, out UIntPtr lpNumberOfBytesRead);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteProcessMemory(
            IntPtr hProcess, IntPtr lpBaseAddress, byte[] lpBuffer, UIntPtr nSize, out UIntPtr lpNumberOfBytesWritten);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(
            IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        [DllImport("psapi.dll", SetLastError = true)]
        private static extern bool EnumProcessModulesEx(
            IntPtr hProcess, [Out] IntPtr[] lphModule, uint cb, out uint lpcbNeeded, uint dwFilterFlag);

        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(
            IntPtr processHandle, int processInformationClass, ref PROCESS_BASIC_INFORMATION processInformation,
            int processInformationLength, out int returnLength);

        [DllImport("ntdll.dll")]
        private static extern int NtSuspendProcess(IntPtr processHandle);

        [DllImport("ntdll.dll")]
        private static extern int NtResumeProcess(IntPtr processHandle);

        private static int Main(string[] args) {
            uint pid = 0;
            bool dryRun = false;

            // Default RVAs for SC2_x64.exe Build 5.0.17.98745 (Base98745)
            uint rvaSwitch = 0x03B6E648;
            uint rvaTable = 0x03A8A2E0;
            // Bit 10 (0x0400) pair: clear 1 -> 0
            uint rvaShadow = 0x0405604C;     // codec A (0x002A7590 / 0x002A9400)
            uint rvaPrimary = 0x03B6ECB0;    // codec B (0x002A7ED0 / 0x002A9870)
            // Bit 6 (0x0040) pair: set 0 -> 1
            uint rvaAuthPrimary = 0x03B6ECBC; // codec A (0x002A7590 / 0x002A9400)
            uint rvaAuthShadow = 0x04056048;  // codec B (0x002A7ED0 / 0x002A9870)
            uint expectedSlot = 6;

            try {
                for (int i = 0; i < args.Length; i++) {
                    string a = args[i];
                    if (a == "--probe") {
                        Console.WriteLine("{\"ok\":true,\"probe\":true}");
                        return 0;
                    }
                    else if (a == "--pid" && i + 1 < args.Length) pid = uint.Parse(args[++i], CultureInfo.InvariantCulture);
                    else if (a == "--dry-run") dryRun = true;
                    else if (a == "--rva-switch" && i + 1 < args.Length) rvaSwitch = ParseHex(args[++i]);
                    else if (a == "--rva-table" && i + 1 < args.Length) rvaTable = ParseHex(args[++i]);
                    else if (a == "--rva-shadow" && i + 1 < args.Length) rvaShadow = ParseHex(args[++i]);
                    else if (a == "--rva-primary" && i + 1 < args.Length) rvaPrimary = ParseHex(args[++i]);
                    else if (a == "--rva-auth-primary" && i + 1 < args.Length) rvaAuthPrimary = ParseHex(args[++i]);
                    else if (a == "--rva-auth-shadow" && i + 1 < args.Length) rvaAuthShadow = ParseHex(args[++i]);
                    else if (a == "--slot" && i + 1 < args.Length) expectedSlot = uint.Parse(args[++i], CultureInfo.InvariantCulture);
                }
            } catch (Exception ex) {
                EmitError(1, "Invalid arguments: " + ex.Message);
                return 1;
            }

            if (pid == 0) {
                EmitError(1, "Usage: GuestInputUnlock.exe --pid <PID> [--dry-run]");
                return 1;
            }

            uint access = PROCESS_QUERY_INFORMATION | PROCESS_VM_READ |
                          (dryRun ? 0u : (PROCESS_VM_WRITE | PROCESS_SUSPEND_RESUME));
            IntPtr hProc = OpenProcess(access, false, pid);
            if (hProc == IntPtr.Zero) {
                EmitError(5, "OpenProcess failed with Win32 error " + Marshal.GetLastWin32Error());
                return 5;
            }

            try {
                // 1. Safety check: process must be SC2_x64.exe
                string imagePath = GetImagePath(hProc);
                if (string.IsNullOrEmpty(imagePath) ||
                    !string.Equals(Path.GetFileName(imagePath), "SC2_x64.exe", StringComparison.OrdinalIgnoreCase)) {
                    EmitError(1, "Safety check failed: target process is not SC2_x64.exe (" + (imagePath ?? "unknown") + ")");
                    return 1;
                }

                // 2. Safety check: command line must contain -listen (offline LAN API mode only)
                string cmdLine = GetCommandLine(hProc);
                if (string.IsNullOrEmpty(cmdLine) ||
                    cmdLine.IndexOf("-listen", StringComparison.OrdinalIgnoreCase) < 0) {
                    EmitError(1, "Safety check failed: target SC2_x64.exe was not launched with -listen");
                    return 1;
                }

                // 3. Locate main module base
                IntPtr moduleBase = GetMainModuleBase(hProc);
                if (moduleBase == IntPtr.Zero) {
                    EmitError(5, "EnumProcessModulesEx failed with Win32 error " + Marshal.GetLastWin32Error());
                    return 5;
                }

                // 4. Verify slot selector matches expected slot (fail-closed)
                byte[] swBuf = ReadExact(hProc, AddPtr(moduleBase, rvaSwitch), 4);
                if (swBuf == null) {
                    EmitError(5, "ReadProcessMemory(switch) failed: Win32 error " + Marshal.GetLastWin32Error());
                    return 5;
                }
                uint sw = BitConverter.ToUInt32(swBuf, 0);
                if (sw != expectedSlot) {
                    EmitError(2, "Slot mismatch: expected " + expectedSlot + ", got " + sw);
                    return 2;
                }

                // 5. Read the 4096-entry S-box table (16 KB, stride 4 bytes, low 16 bits used)
                byte[] tableBuf = ReadExact(hProc, AddPtr(moduleBase, rvaTable), 4096 * 4);
                if (tableBuf == null) {
                    EmitError(5, "ReadProcessMemory(table) failed: Win32 error " + Marshal.GetLastWin32Error());
                    return 5;
                }

                // 6. Atomically read, validate, and update BOTH flag pairs while SC2 is suspended (<0.2ms)
                bool suspended = false;
                if (!dryRun && NtSuspendProcess(hProc) == 0) {
                    suspended = true;
                }
                try {
                    byte[] shadowRaw = ReadExact(hProc, AddPtr(moduleBase, rvaShadow), 4);
                    byte[] primaryRaw = ReadExact(hProc, AddPtr(moduleBase, rvaPrimary), 4);
                    byte[] authPrimRaw = ReadExact(hProc, AddPtr(moduleBase, rvaAuthPrimary), 4);
                    byte[] authShadRaw = ReadExact(hProc, AddPtr(moduleBase, rvaAuthShadow), 4);
                    if (shadowRaw == null || primaryRaw == null || authPrimRaw == null || authShadRaw == null) {
                        EmitError(5, "ReadProcessMemory(flags) failed: Win32 error " + Marshal.GetLastWin32Error());
                        return 5;
                    }

                    // Decode Bit 10 pair (shadow=codecA, primary=codecB)
                    ushort sLo, sHi, pLo, pHi;
                    DecodeCodecA(tableBuf, shadowRaw, out sLo, out sHi);
                    DecodeCodecB(tableBuf, primaryRaw, out pLo, out pHi);
                    int sBit10 = (sLo >> 10) & 1;
                    int pBit10 = (pLo >> 10) & 1;
                    if (sBit10 != pBit10) {
                        EmitError(3, "Bit-10 shadow/primary mismatch (shadow=" + sBit10 + ", primary=" + pBit10 + ")");
                        return 3;
                    }

                    // Decode Bit 6 pair (authPrimary=codecA, authShadow=codecB)
                    ushort apLo, apHi, asLo, asHi;
                    DecodeCodecA(tableBuf, authPrimRaw, out apLo, out apHi);
                    DecodeCodecB(tableBuf, authShadRaw, out asLo, out asHi);
                    int apBit6 = (apLo >> 6) & 1;
                    int asBit6 = (asLo >> 6) & 1;
                    if (apBit6 != asBit6) {
                        EmitError(3, "Bit-6 auth primary/shadow mismatch (primary=" + apBit6 + ", shadow=" + asBit6 + ")");
                        return 3;
                    }

                    bool needClearBit10 = (sBit10 == 1);
                    bool needSetBit6 = (apBit6 == 0);

                    if (!needClearBit10 && !needSetBit6) {
                        EmitSuccess(dryRun, pid, moduleBase, sw, "already_unlocked", sLo, pLo, apLo, asLo, 0);
                        return 0;
                    }

                    if (dryRun) {
                        EmitSuccess(true, pid, moduleBase, sw, "verified_locked", sLo, pLo, apLo, asLo, 0);
                        return 0;
                    }

                    int bytesWritten = 0;
                    if (needClearBit10) {
                        sLo = (ushort)(sLo & ~0x0400);
                        pLo = (ushort)(pLo & ~0x0400);
                        if (!WriteExact(hProc, AddPtr(moduleBase, rvaShadow), EncodeCodecA(tableBuf, sLo, sHi)) ||
                            !WriteExact(hProc, AddPtr(moduleBase, rvaPrimary), EncodeCodecB(tableBuf, pLo, pHi))) {
                            EmitError(5, "WriteProcessMemory(bit10) failed: Win32 error " + Marshal.GetLastWin32Error());
                            return 5;
                        }
                        bytesWritten += 8;
                    }

                    if (needSetBit6) {
                        apLo = (ushort)(apLo | 0x0040);
                        asLo = (ushort)(asLo | 0x0040);
                        if (!WriteExact(hProc, AddPtr(moduleBase, rvaAuthPrimary), EncodeCodecA(tableBuf, apLo, apHi)) ||
                            !WriteExact(hProc, AddPtr(moduleBase, rvaAuthShadow), EncodeCodecB(tableBuf, asLo, asHi))) {
                            EmitError(5, "WriteProcessMemory(bit6) failed: Win32 error " + Marshal.GetLastWin32Error());
                            return 5;
                        }
                        bytesWritten += 8;
                    }

                    EmitSuccess(false, pid, moduleBase, sw, "unlocked", sLo, pLo, apLo, asLo, bytesWritten);
                    return 0;
                } finally {
                    if (suspended) {
                        NtResumeProcess(hProc);
                    }
                }
            } finally {
                CloseHandle(hProc);
            }
        }

        // Codec A (0x002A7590 / 0x002A9400): sub/sub decode, add/add encode
        private static void DecodeCodecA(byte[] tbl, byte[] raw, out ushort lo, out ushort hi) {
            ushort dx = BitConverter.ToUInt16(raw, 0);
            ushort w2 = BitConverter.ToUInt16(raw, 2);
            hi = (ushort)((w2 - Tbl(tbl, dx)) & 0xFFFF);
            lo = (ushort)((dx - Tbl(tbl, hi)) & 0xFFFF);
        }

        private static byte[] EncodeCodecA(byte[] tbl, ushort lo, ushort hi) {
            ushort dx = (ushort)((Tbl(tbl, hi) + lo) & 0xFFFF);
            ushort w2 = (ushort)((Tbl(tbl, dx) + hi) & 0xFFFF);
            return PackU16Pair(dx, w2);
        }

        // Codec B (0x002A7ED0 / 0x002A9870): xor/add decode, sub/xor encode
        private static void DecodeCodecB(byte[] tbl, byte[] raw, out ushort lo, out ushort hi) {
            ushort dx = BitConverter.ToUInt16(raw, 0);
            ushort w2 = BitConverter.ToUInt16(raw, 2);
            hi = (ushort)(Tbl(tbl, dx) ^ w2);
            lo = (ushort)((Tbl(tbl, hi) + dx) & 0xFFFF);
        }

        private static byte[] EncodeCodecB(byte[] tbl, ushort lo, ushort hi) {
            ushort dx = (ushort)((lo - Tbl(tbl, hi)) & 0xFFFF);
            ushort w2 = (ushort)(Tbl(tbl, dx) ^ hi);
            return PackU16Pair(dx, w2);
        }

        private static ushort Tbl(byte[] tableBuf, ushort idx) {
            return BitConverter.ToUInt16(tableBuf, (idx & 0xFFF) * 4);
        }

        private static byte[] PackU16Pair(ushort a, ushort b) {
            return new byte[] {
                (byte)(a & 0xFF), (byte)((a >> 8) & 0xFF),
                (byte)(b & 0xFF), (byte)((b >> 8) & 0xFF),
            };
        }

        private static uint ParseHex(string s) {
            s = s.Trim();
            if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) s = s.Substring(2);
            return uint.Parse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }

        private static string GetImagePath(IntPtr hProc) {
            var sb = new StringBuilder(1024);
            uint sz = (uint)sb.Capacity;
            if (!QueryFullProcessImageNameW(hProc, 0, sb, ref sz)) return null;
            return sb.ToString();
        }

        private static string GetCommandLine(IntPtr hProc) {
            var pbi = new PROCESS_BASIC_INFORMATION();
            int retLen;
            int status = NtQueryInformationProcess(hProc, 0, ref pbi, Marshal.SizeOf(pbi), out retLen);
            if (status != 0 || pbi.PebBaseAddress == IntPtr.Zero) return null;

            byte[] ptrBuf = ReadExact(hProc, AddPtr(pbi.PebBaseAddress, 0x20), 8);
            if (ptrBuf == null) return null;
            IntPtr procParams = new IntPtr(BitConverter.ToInt64(ptrBuf, 0));
            if (procParams == IntPtr.Zero) return null;

            byte[] usBuf = ReadExact(hProc, AddPtr(procParams, 0x70), 16);
            if (usBuf == null) return null;
            ushort byteLen = BitConverter.ToUInt16(usBuf, 0);
            IntPtr strPtr = new IntPtr(BitConverter.ToInt64(usBuf, 8));
            if (byteLen == 0 || byteLen > 32768 || strPtr == IntPtr.Zero) return null;

            byte[] strBytes = ReadExact(hProc, strPtr, byteLen);
            if (strBytes == null) return null;
            return Encoding.Unicode.GetString(strBytes);
        }

        private static IntPtr GetMainModuleBase(IntPtr hProc) {
            var mods = new IntPtr[64];
            uint needed;
            if (!EnumProcessModulesEx(hProc, mods, (uint)(mods.Length * IntPtr.Size), out needed, LIST_MODULES_ALL)) {
                return IntPtr.Zero;
            }
            return needed >= IntPtr.Size ? mods[0] : IntPtr.Zero;
        }

        private static byte[] ReadExact(IntPtr hProc, IntPtr addr, int size) {
            byte[] buf = new byte[size];
            UIntPtr nread;
            if (!ReadProcessMemory(hProc, addr, buf, new UIntPtr((uint)size), out nread) ||
                nread.ToUInt64() != (ulong)size) {
                return null;
            }
            return buf;
        }

        private static bool WriteExact(IntPtr hProc, IntPtr addr, byte[] data) {
            UIntPtr nwritten;
            return WriteProcessMemory(hProc, addr, data, new UIntPtr((uint)data.Length), out nwritten) &&
                   nwritten.ToUInt64() == (ulong)data.Length;
        }

        private static IntPtr AddPtr(IntPtr basePtr, uint offset) {
            return new IntPtr(basePtr.ToInt64() + offset);
        }

        private static string EscapeJson(string s) {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "").Replace("\n", " ");
        }

        private static void EmitSuccess(
            bool dryRun, uint pid, IntPtr moduleBase, uint sw, string status,
            ushort shadowLo, ushort primaryLo, ushort authPrimLo, ushort authShadLo, int bytesWritten) {
            Console.WriteLine(
                "{\"ok\":true,\"dryRun\":" + (dryRun ? "true" : "false") +
                ",\"pid\":" + pid +
                ",\"moduleBase\":\"0x" + moduleBase.ToInt64().ToString("X", CultureInfo.InvariantCulture) + "\"" +
                ",\"slot\":" + sw +
                ",\"status\":\"" + status + "\"" +
                ",\"shadowLo\":\"0x" + shadowLo.ToString("X4", CultureInfo.InvariantCulture) + "\"" +
                ",\"primaryLo\":\"0x" + primaryLo.ToString("X4", CultureInfo.InvariantCulture) + "\"" +
                ",\"authPrimaryLo\":\"0x" + authPrimLo.ToString("X4", CultureInfo.InvariantCulture) + "\"" +
                ",\"authShadowLo\":\"0x" + authShadLo.ToString("X4", CultureInfo.InvariantCulture) + "\"" +
                ",\"bytesWritten\":" + bytesWritten + "}");
        }

        private static void EmitError(int code, string message) {
            Console.WriteLine("{\"ok\":false,\"code\":" + code + ",\"error\":\"" + EscapeJson(message) + "\"}");
        }
    }
}
