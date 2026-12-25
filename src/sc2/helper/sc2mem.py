"""Guarded access to the data memory of an offline (-listen) SC2_x64.exe.

open_sc2() is the only way in. It refuses any process that is not SC2_x64.exe,
was not started with -listen, or whose own executable does not match the SHA-256
pinned in profiles.json.
"""
import contextlib
import ctypes
import hashlib
import json
import os
import struct
from ctypes import wintypes

EXIT_REFUSED = 1   # bad arguments, unsupported build, not SC2_x64.exe, or no -listen
EXIT_SLOT = 2      # runtime slot is not the expected one (often: SC2 still starting)
EXIT_INVARIANT = 3  # the two copies of a flag disagree
EXIT_HASH = 4      # SC2_x64.exe is not the pinned build
EXIT_WIN32 = 5     # Win32 / NT call failed
EXIT_INTERNAL = 70  # bug in the helper

PROFILES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "profiles.json")


class HelperError(Exception):
    def __init__(self, code, message, **fields):
        super().__init__(message)
        self.code = code
        self.fields = fields


def load_profile(build, path=PROFILES_PATH):
    with open(path, encoding="utf-8") as f:
        profiles = json.load(f)
    raw = profiles.get(str(build))
    if raw is None:
        raise HelperError(EXIT_REFUSED, "Unsupported SC2 build %s" % build, status="unsupported_build")
    return {k: int(v, 16) if k.startswith(("rva", "off")) else v for k, v in raw.items()}


def unpack_u32(raw):
    return struct.unpack("<I", raw)[0]


def raise_own_priority(high):
    """HIGH_PRIORITY_CLASS while a write has to land within a few ms, NORMAL otherwise."""
    k32 = ctypes.WinDLL("kernel32")
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.SetPriorityClass.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    k32.SetPriorityClass(k32.GetCurrentProcess(), 0x80 if high else 0x20)


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


class ProcessBasicInformation(ctypes.Structure):
    _fields_ = [
        ("ExitStatus", ctypes.c_void_p),
        ("PebBaseAddress", ctypes.c_void_p),
        ("AffinityMask", ctypes.c_void_p),
        ("BasePriority", ctypes.c_void_p),
        ("UniqueProcessId", ctypes.c_void_p),
        ("InheritedFromUniqueProcessId", ctypes.c_void_p),
    ]


class Win32:
    """Thin ctypes layer. Tests replace it with an in-memory fake."""

    VM_READ = 0x0010
    VM_WRITE = 0x0020
    QUERY_INFORMATION = 0x0400
    SUSPEND_RESUME = 0x0800
    LIST_MODULES_ALL = 0x03

    def __init__(self):
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        ntdll = ctypes.WinDLL("ntdll")
        size_p = ctypes.POINTER(ctypes.c_size_t)

        def bind(dll, name, restype, *argtypes):
            fn = getattr(dll, name)
            fn.restype = restype
            fn.argtypes = argtypes
            return fn

        self._pid = bind(k32, "GetCurrentProcessId", wintypes.DWORD)
        self._open = bind(k32, "OpenProcess", wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        self._close = bind(k32, "CloseHandle", wintypes.BOOL, wintypes.HANDLE)
        self._read = bind(k32, "ReadProcessMemory", wintypes.BOOL, wintypes.HANDLE,
                          ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, size_p)
        self._write = bind(k32, "WriteProcessMemory", wintypes.BOOL, wintypes.HANDLE,
                           ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, size_p)
        self._image = bind(k32, "QueryFullProcessImageNameW", wintypes.BOOL, wintypes.HANDLE,
                           wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
        self._modules = bind(psapi, "EnumProcessModulesEx", wintypes.BOOL, wintypes.HANDLE,
                             ctypes.POINTER(wintypes.HMODULE), wintypes.DWORD,
                             ctypes.POINTER(wintypes.DWORD), wintypes.DWORD)
        self._query = bind(ntdll, "NtQueryInformationProcess", ctypes.c_long, wintypes.HANDLE,
                           ctypes.c_int, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG))
        self._suspend = bind(ntdll, "NtSuspendProcess", ctypes.c_long, wintypes.HANDLE)
        self._resume = bind(ntdll, "NtResumeProcess", ctypes.c_long, wintypes.HANDLE)

    @staticmethod
    def _fail(what):
        raise HelperError(EXIT_WIN32, "%s failed with Win32 error %d" % (what, ctypes.get_last_error()))

    def current_pid(self):
        return self._pid()

    def open(self, pid, writable):
        access = self.QUERY_INFORMATION | self.VM_READ
        if writable:
            access |= self.VM_WRITE | self.SUSPEND_RESUME
        return self._open(access, False, pid) or self._fail("OpenProcess")

    def close(self, handle):
        self._close(handle)

    def image_path(self, handle):
        buf = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buf))
        if not self._image(handle, 0, buf, ctypes.byref(size)):
            self._fail("QueryFullProcessImageNameW")
        return buf.value

    def command_line(self, handle):
        info = ProcessBasicInformation()
        status = self._query(handle, 0, ctypes.byref(info), ctypes.sizeof(info), None)
        if status != 0 or not info.PebBaseAddress:
            return ""
        params, = struct.unpack("<Q", self.read(handle, info.PebBaseAddress + 0x20, 8))
        if not params:
            return ""
        length, text = struct.unpack("<H6xQ", self.read(handle, params + 0x70, 16))
        if not length or not text:
            return ""
        return self.read(handle, text, length).decode("utf-16-le", "replace")

    def module_base(self, handle):
        mods = (wintypes.HMODULE * 1)()
        needed = wintypes.DWORD()
        if not self._modules(handle, mods, ctypes.sizeof(mods), ctypes.byref(needed),
                             self.LIST_MODULES_ALL) or not mods[0]:
            self._fail("EnumProcessModulesEx")
        return mods[0]

    def read(self, handle, address, size):
        buf = ctypes.create_string_buffer(size)
        done = ctypes.c_size_t()
        if not self._read(handle, address, buf, size, ctypes.byref(done)) or done.value != size:
            self._fail("ReadProcessMemory(0x%X)" % address)
        return buf.raw

    def write(self, handle, address, data):
        done = ctypes.c_size_t()
        if not self._write(handle, address, data, len(data), ctypes.byref(done)) or done.value != len(data):
            self._fail("WriteProcessMemory(0x%X)" % address)

    def suspend(self, handle):
        return self._suspend(handle)

    def resume(self, handle):
        return self._resume(handle)


class Sc2Process:
    """A verified SC2 process. Get one from open_sc2()."""

    def __init__(self, api, handle, pid, base):
        self._api = api
        self._handle = handle
        self.pid = pid
        self.module_base = base

    def read(self, address, size):
        return self._api.read(self._handle, address, size)

    def read_rva(self, rva, size):
        return self.read(self.module_base + rva, size)

    def u8(self, rva):
        return self.read_rva(rva, 1)[0]

    def u32(self, rva):
        return unpack_u32(self.read_rva(rva, 4))

    def pointer(self, address):
        return struct.unpack("<Q", self.read(address, 8))[0]

    def write_all(self, writes):
        """Writes [(address, new, old)]. If one fails, puts the old bytes back and raises."""
        for i, (address, new, _) in enumerate(writes):
            try:
                self._api.write(self._handle, address, new)
            except HelperError as err:
                restored = True
                for addr, _, old in reversed(writes[:i + 1]):
                    try:
                        self._api.write(self._handle, addr, old)
                    except HelperError:
                        restored = False
                raise HelperError(err.code, str(err), rolledBack=restored) from None

    @contextlib.contextmanager
    def suspended(self):
        """Keep the body short and free of blocking calls: SC2 is frozen inside it."""
        status = self._api.suspend(self._handle)
        if status != 0:
            raise HelperError(EXIT_WIN32, "NtSuspendProcess failed with NTSTATUS 0x%08X" % (status & 0xFFFFFFFF))
        try:
            yield
        finally:
            self._api.resume(self._handle)


@contextlib.contextmanager
def open_sc2(pid, profile, writable, api=None):
    api = api or Win32()
    handle = api.open(pid, writable)
    try:
        image = api.image_path(handle)
        if os.path.basename(image).lower() != "sc2_x64.exe":
            raise HelperError(EXIT_REFUSED, "Safety check failed: target process is not SC2_x64.exe (%s)" % image)
        if "-listen" not in api.command_line(handle).lower():
            raise HelperError(EXIT_REFUSED, "Safety check failed: target SC2_x64.exe was not launched with -listen")
        try:
            actual = sha256_file(image)
        except OSError as err:
            raise HelperError(EXIT_HASH, "Cannot hash SC2_x64.exe: %s" % err, status="hash_error") from None
        if actual != profile["sha256"]:
            raise HelperError(
                EXIT_HASH, "SC2_x64.exe SHA-256 hash_mismatch (expected %s, actual %s)" % (profile["sha256"], actual),
                status="hash_mismatch", expectedSha256=profile["sha256"], actualSha256=actual)
        yield Sc2Process(api, handle, pid, api.module_base(handle))
    finally:
        api.close(handle)
