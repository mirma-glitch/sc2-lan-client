'use strict';

const { execFile } = require('child_process');

// Standard SC2 UnitTypeId table (stable across 5.0.x / Base98745)
// { name, cat: 'worker'|'base'|'army'|'struct', supply }
const UNIT_CATALOG = {
  // Terran
  45: { name: 'SCV', cat: 'worker', supply: 1 },
  18: { name: 'Command Center', cat: 'base', supply: 0 },
  132: { name: 'Orbital Command', cat: 'base', supply: 0 },
  130: { name: 'Planetary Fortress', cat: 'base', supply: 0 },
  19: { name: 'Supply Depot', cat: 'struct', supply: 0 },
  47: { name: 'Supply Depot', cat: 'struct', supply: 0 },
  20: { name: 'Refinery', cat: 'struct', supply: 0 },
  21: { name: 'Barracks', cat: 'struct', supply: 0 },
  22: { name: 'Engineering Bay', cat: 'struct', supply: 0 },
  23: { name: 'Missile Turret', cat: 'struct', supply: 0 },
  24: { name: 'Bunker', cat: 'struct', supply: 0 },
  25: { name: 'Sensor Tower', cat: 'struct', supply: 0 },
  26: { name: 'Ghost Academy', cat: 'struct', supply: 0 },
  27: { name: 'Factory', cat: 'struct', supply: 0 },
  28: { name: 'Starport', cat: 'struct', supply: 0 },
  29: { name: 'Armory', cat: 'struct', supply: 0 },
  30: { name: 'Fusion Core', cat: 'struct', supply: 0 },
  48: { name: 'Marine', cat: 'army', supply: 1 },
  49: { name: 'Reaper', cat: 'army', supply: 1 },
  50: { name: 'Ghost', cat: 'army', supply: 2 },
  51: { name: 'Marauder', cat: 'army', supply: 2 },
  52: { name: 'Thor', cat: 'army', supply: 6 },
  691: { name: 'Thor', cat: 'army', supply: 6 },
  53: { name: 'Hellion', cat: 'army', supply: 2 },
  484: { name: 'Hellbat', cat: 'army', supply: 2 },
  54: { name: 'Medivac', cat: 'army', supply: 2 },
  55: { name: 'Banshee', cat: 'army', supply: 3 },
  56: { name: 'Raven', cat: 'army', supply: 2 },
  57: { name: 'Battlecruiser', cat: 'army', supply: 6 },
  32: { name: 'Siege Tank', cat: 'army', supply: 3 },
  33: { name: 'Siege Tank', cat: 'army', supply: 3 },
  34: { name: 'Viking', cat: 'army', supply: 2 },
  35: { name: 'Viking', cat: 'army', supply: 2 },
  498: { name: 'Widow Mine', cat: 'army', supply: 2 },
  500: { name: 'Widow Mine', cat: 'army', supply: 2 },
  689: { name: 'Liberator', cat: 'army', supply: 3 },
  734: { name: 'Liberator', cat: 'army', supply: 3 },
  692: { name: 'Cyclone', cat: 'army', supply: 3 },

  // Protoss
  84: { name: 'Probe', cat: 'worker', supply: 1 },
  59: { name: 'Nexus', cat: 'base', supply: 0 },
  60: { name: 'Pylon', cat: 'struct', supply: 0 },
  61: { name: 'Assimilator', cat: 'struct', supply: 0 },
  62: { name: 'Gateway', cat: 'struct', supply: 0 },
  133: { name: 'Warp Gate', cat: 'struct', supply: 0 },
  63: { name: 'Forge', cat: 'struct', supply: 0 },
  64: { name: 'Fleet Beacon', cat: 'struct', supply: 0 },
  65: { name: 'Twilight Council', cat: 'struct', supply: 0 },
  66: { name: 'Photon Cannon', cat: 'struct', supply: 0 },
  67: { name: 'Stargate', cat: 'struct', supply: 0 },
  68: { name: 'Templar Archive', cat: 'struct', supply: 0 },
  69: { name: 'Dark Shrine', cat: 'struct', supply: 0 },
  70: { name: 'Robotics Bay', cat: 'struct', supply: 0 },
  71: { name: 'Robotics Facility', cat: 'struct', supply: 0 },
  72: { name: 'Cybernetics Core', cat: 'struct', supply: 0 },
  1910: { name: 'Shield Battery', cat: 'struct', supply: 0 },
  73: { name: 'Zealot', cat: 'army', supply: 2 },
  74: { name: 'Stalker', cat: 'army', supply: 2 },
  75: { name: 'High Templar', cat: 'army', supply: 2 },
  76: { name: 'Dark Templar', cat: 'army', supply: 2 },
  77: { name: 'Sentry', cat: 'army', supply: 2 },
  78: { name: 'Phoenix', cat: 'army', supply: 2 },
  79: { name: 'Carrier', cat: 'army', supply: 6 },
  80: { name: 'Void Ray', cat: 'army', supply: 4 },
  81: { name: 'Warp Prism', cat: 'army', supply: 2 },
  136: { name: 'Warp Prism', cat: 'army', supply: 2 },
  82: { name: 'Observer', cat: 'army', supply: 1 },
  83: { name: 'Immortal', cat: 'army', supply: 4 },
  4: { name: 'Colossus', cat: 'army', supply: 6 },
  141: { name: 'Archon', cat: 'army', supply: 4 },
  488: { name: 'Mothership', cat: 'army', supply: 8 },
  495: { name: 'Oracle', cat: 'army', supply: 3 },
  496: { name: 'Tempest', cat: 'army', supply: 5 },
  694: { name: 'Disruptor', cat: 'army', supply: 3 },
  311: { name: 'Adept', cat: 'army', supply: 2 },

  // Zerg
  104: { name: 'Drone', cat: 'worker', supply: 1 },
  86: { name: 'Hatchery', cat: 'base', supply: 0 },
  100: { name: 'Lair', cat: 'base', supply: 0 },
  101: { name: 'Hive', cat: 'base', supply: 0 },
  87: { name: 'Creep Tumor', cat: 'struct', supply: 0 },
  88: { name: 'Extractor', cat: 'struct', supply: 0 },
  89: { name: 'Spawning Pool', cat: 'struct', supply: 0 },
  90: { name: 'Evolution Chamber', cat: 'struct', supply: 0 },
  91: { name: 'Hydralisk Den', cat: 'struct', supply: 0 },
  92: { name: 'Spire', cat: 'struct', supply: 0 },
  102: { name: 'Greater Spire', cat: 'struct', supply: 0 },
  93: { name: 'Ultralisk Cavern', cat: 'struct', supply: 0 },
  94: { name: 'Infestation Pit', cat: 'struct', supply: 0 },
  95: { name: 'Nydus Network', cat: 'struct', supply: 0 },
  96: { name: 'Baneling Nest', cat: 'struct', supply: 0 },
  97: { name: 'Roach Warren', cat: 'struct', supply: 0 },
  98: { name: 'Spine Crawler', cat: 'struct', supply: 0 },
  99: { name: 'Spore Crawler', cat: 'struct', supply: 0 },
  504: { name: 'Lurker Den', cat: 'struct', supply: 0 },
  105: { name: 'Zergling', cat: 'army', supply: 0.5 },
  106: { name: 'Overlord', cat: 'struct', supply: 0 },
  129: { name: 'Overseer', cat: 'army', supply: 0 },
  107: { name: 'Hydralisk', cat: 'army', supply: 2 },
  108: { name: 'Mutalisk', cat: 'army', supply: 2 },
  109: { name: 'Ultralisk', cat: 'army', supply: 6 },
  110: { name: 'Roach', cat: 'army', supply: 2 },
  111: { name: 'Infestor', cat: 'army', supply: 2 },
  112: { name: 'Corruptor', cat: 'army', supply: 2 },
  114: { name: 'Brood Lord', cat: 'army', supply: 4 },
  9: { name: 'Baneling', cat: 'army', supply: 0.5 },
  126: { name: 'Queen', cat: 'army', supply: 2 },
  688: { name: 'Ravager', cat: 'army', supply: 3 },
  502: { name: 'Lurker', cat: 'army', supply: 3 },
  503: { name: 'Lurker', cat: 'army', supply: 3 },
  499: { name: 'Viper', cat: 'army', supply: 3 },
  494: { name: 'Swarm Host', cat: 'army', supply: 3 },
};

function formatLoops(loops) {
  const sec = Math.max(0, Math.floor((loops || 0) / 22.4));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Summarizes raw_data units from an Observer RequestObservation into live
 * broadcast telemetry for Player 1 and Player 2 (Observer++ / WCS style).
 */
function buildBroadcastTelemetry({ gameLoop = 0, mapName = '', playerMeta = [], rawData = null }) {
  const byId = new Map();
  for (const id of [1, 2]) {
    const meta = playerMeta.find((p) => p.playerId === id) || {};
    byId.set(id, {
      playerId: id,
      name: meta.playerName || `Player ${id}`,
      race: meta.raceActual || meta.raceRequested || 'Random',
      workers: 0,
      bases: 0,
      armySupply: 0,
      totalSupply: 0,
      armyUnits: new Map(), // name -> count
      production: [], // [{ name, progress }]
      structures: new Map(), // name -> count
    });
  }

  const units = rawData?.units || [];
  for (const u of units) {
    const p = byId.get(u.owner);
    if (!p) continue;
    const info = UNIT_CATALOG[u.unitType];
    if (!info) continue;

    if (u.buildProgress < 0.999) {
      p.production.push({
        name: info.name,
        progress: Math.round(u.buildProgress * 100),
      });
      continue;
    }

    if (info.cat === 'worker') {
      p.workers += 1;
      p.totalSupply += info.supply;
    } else if (info.cat === 'base') {
      p.bases += 1;
      p.structures.set(info.name, (p.structures.get(info.name) || 0) + 1);
    } else if (info.cat === 'army') {
      p.armySupply += info.supply;
      p.totalSupply += info.supply;
      p.armyUnits.set(info.name, (p.armyUnits.get(info.name) || 0) + 1);
    } else if (info.cat === 'struct') {
      p.structures.set(info.name, (p.structures.get(info.name) || 0) + 1);
    }

    // Track active training / upgrade orders on production structures
    if ((info.cat === 'base' || info.cat === 'struct') && u.orders?.length) {
      for (const ord of u.orders) {
        if (ord.progress > 0 && ord.progress < 0.999) {
          p.production.push({
            name: `${info.name} Queue`,
            progress: Math.round(ord.progress * 100),
          });
        }
      }
    }
  }

  const players = [1, 2].map((id) => {
    const p = byId.get(id);
    const armyList = Array.from(p.armyUnits.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);
    const structList = Array.from(p.structures.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
    return {
      playerId: p.playerId,
      name: p.name,
      race: p.race,
      workers: p.workers,
      bases: p.bases,
      armySupply: Math.round(p.armySupply),
      totalSupply: Math.round(p.totalSupply),
      army: armyList,
      structures: structList,
      production: p.production.slice(0, 10),
    };
  });

  return {
    gameLoop,
    timeStr: formatLoops(gameLoop),
    mapName,
    camera: rawData?.camera || null,
    players,
  };
}

/**
 * Sends a clean SC2 observer hotkey to a running SC2_x64.exe window (Windows-only, 100% SAC-safe).
 * - 'timeline': Ctrl+Shift+T (collapses SC2 replay timeline scrubber bar)
 * - 'full': Ctrl+W (hides SC2 bottom console for pure 3D viewport + Pro Caster Overlay)
 */
function sendObserverWindowHotkey(pid, mode = 'timeline') {
  if (process.platform !== 'win32' || !pid) return Promise.resolve(false);
  const keySeq = mode === 'full' ? '^w' : '^+t';
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
$code = 'using System; using System.Runtime.InteropServices; public class Wk { [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); }'
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {
  [Wk]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 120
  [System.Windows.Forms.SendKeys]::SendWait('${keySeq}')
}
`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000 }, () => resolve(true));
  });
}

/**
 * Seamlessly swaps Standby SC2 window into Active SC2's exact position/size and brings it to front,
 * then minimizes/hides the old Active SC2 window (100% SAC-safe User32 via PowerShell).
 */
function swapObserverWindows(oldPid, newPid) {
  if (process.platform !== 'win32' || !oldPid || !newPid) return Promise.resolve(false);
  const ps = `
$code = @"
using System;
using System.Runtime.InteropServices;
public class WinSwap {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
$pOld = Get-Process -Id ${Number(oldPid)} -ErrorAction SilentlyContinue
$pNew = Get-Process -Id ${Number(newPid)} -ErrorAction SilentlyContinue
if ($pOld -and $pNew -and $pOld.MainWindowHandle -ne [IntPtr]::Zero -and $pNew.MainWindowHandle -ne [IntPtr]::Zero) {
  $r = New-Object WinSwap+RECT
  [WinSwap]::GetWindowRect($pOld.MainWindowHandle, [ref]$r) | Out-Null
  [WinSwap]::ShowWindow($pNew.MainWindowHandle, 9) | Out-Null
  [WinSwap]::SetWindowPos($pNew.MainWindowHandle, [IntPtr]::Zero, $r.Left, $r.Top, [Math]::Max(320, $r.Right - $r.Left), [Math]::Max(240, $r.Bottom - $r.Top), 0x0040) | Out-Null
  [WinSwap]::SetForegroundWindow($pNew.MainWindowHandle) | Out-Null
  [WinSwap]::ShowWindow($pOld.MainWindowHandle, 6) | Out-Null
}
`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000 }, () => resolve(true));
  });
}

/**
 * Applies DX11-safe borderless full-monitor styling (WS_POPUP + monitor rect)
 * via Win32 SetWindowLongPtr to a Windowed (displayMode=0) SC2_x64.exe instance.
 * Prevents DX11 "Graphics device is not available" contention when dual-buffering.
 */
function applyBorderlessPopupWindow(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve(false);
  const ps = `
$code = @"
using System;
using System.Runtime.InteropServices;
public class WinBorderless {
  public const int GWL_STYLE = -16;
  public const long WS_CAPTION = 0x00C00000L;
  public const long WS_THICKFRAME = 0x00040000L;
  public const long WS_MINIMIZEBOX = 0x00020000L;
  public const long WS_MAXIMIZEBOX = 0x00010000L;
  public const long WS_SYSMENU = 0x00080000L;
  public const long WS_POPUP = 0x80000000L;
  public const uint MONITOR_DEFAULTTONEAREST = 2;
  public const uint SWP_FRAMECHANGED = 0x0020;
  public const uint SWP_SHOWWINDOW = 0x0040;
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) {
  $h = $p.MainWindowHandle
  $style = [WinBorderless]::GetWindowLongPtr($h, [WinBorderless]::GWL_STYLE).ToInt64()
  $newStyle = ($style -band (-bnot ([WinBorderless]::WS_CAPTION -bor [WinBorderless]::WS_THICKFRAME -bor [WinBorderless]::WS_MINIMIZEBOX -bor [WinBorderless]::WS_MAXIMIZEBOX -bor [WinBorderless]::WS_SYSMENU))) -bor [WinBorderless]::WS_POPUP
  [WinBorderless]::SetWindowLongPtr($h, [WinBorderless]::GWL_STYLE, [IntPtr]$newStyle) | Out-Null
  $mon = [WinBorderless]::MonitorFromWindow($h, [WinBorderless]::MONITOR_DEFAULTTONEAREST)
  $mi = New-Object WinBorderless+MONITORINFO
  $mi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mi)
  if ([WinBorderless]::GetMonitorInfo($mon, [ref]$mi)) {
    $w = [Math]::Max(320, $mi.rcMonitor.Right - $mi.rcMonitor.Left)
    $ht = [Math]::Max(240, $mi.rcMonitor.Bottom - $mi.rcMonitor.Top)
    [WinBorderless]::SetWindowPos($h, [IntPtr]::Zero, $mi.rcMonitor.Left, $mi.rcMonitor.Top, $w, $ht, [WinBorderless]::SWP_FRAMECHANGED -bor [WinBorderless]::SWP_SHOWWINDOW) | Out-Null
  }
}
`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 6000 }, () => resolve(true));
  });
}

function minimizeWindow(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve(false);
  const ps = `
$code = 'using System; using System.Runtime.InteropServices; public class Wm { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c); }'
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue
if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { [Wm]::ShowWindow($p.MainWindowHandle, 6) | Out-Null }
`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 5000 }, () => resolve(true));
  });
}

module.exports = {
  UNIT_CATALOG,
  buildBroadcastTelemetry,
  sendObserverWindowHotkey,
  swapObserverWindows,
  applyBorderlessPopupWindow,
  minimizeWindow,
  formatLoops,
};
