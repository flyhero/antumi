import { execFile, spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'

// Opens the real app behind an agent's check-in link (Windows). An empty `<scheme>://` link starts the
// client in the background or opens a web page without showing its window, so the executable the
// installer registered for the scheme is launched instead. No install path is hardcoded.

// no-window: the app runs but showed no window. unknown: Windows would not let us look.
export type WindowOutcome = 'shown' | 'no-window' | 'unknown'

export type CheckinAppDeps = {
  platform?: NodeJS.Platform
  registeredCommand?: (scheme: string) => Promise<string | null>
  exists?: (file: string) => Promise<boolean>
  launch?: (executable: string) => Promise<boolean>
  showWindow?: (executable: string) => Promise<WindowOutcome>
  openExternal?: (url: string) => Promise<void>
}

export function schemeOfUrl(url: string): string | null {
  return /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1] ?? null
}

export function executableOfCommand(command: string): string | null {
  const text = command.trim()
  return /^"([^"]+)"/.exec(text)?.[1] ?? /^(.+?\.exe)(?=\s|$)/i.exec(text)?.[1] ?? null
}

// reg.exe answers in the console's code page, which garbles a path with Chinese in it. HKCR already
// merges the user's and the machine's registrations, and GetValue expands %VARIABLES%.
export const COMMAND_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$key = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($env:ANTUMI_APP_SCHEME + '\shell\open\command')
if ($key) { [Console]::Out.Write([string]$key.GetValue('')) }
`

// Prefers a window already on screen or minimized. A hidden one (closed to the tray) is taken only
// after a moment, as an app still starting shows its own. The size leaves out helpers and floating buttons.
export const SHOW_WINDOW_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class AntumiCheckinApp {
  delegate bool EnumProc(IntPtr window, IntPtr data);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct Placement {
    public int Length, Flags, ShowCmd, MinX, MinY, MaxX, MaxY;
    public Rect Normal;
  }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc each, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint which);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr window, ref Placement placement);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int command);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);

  public static IntPtr Find(int[] pids, bool hidden) {
    HashSet<uint> wanted = new HashSet<uint>();
    foreach (int pid in pids) wanted.Add((uint)pid);
    IntPtr best = IntPtr.Zero;
    long bestArea = 0;
    EnumWindows(delegate(IntPtr window, IntPtr data) {
      uint pid;
      GetWindowThreadProcessId(window, out pid);
      if (!wanted.Contains(pid) || IsWindowVisible(window) == hidden) return true;
      if (GetWindow(window, 4) != IntPtr.Zero || GetWindowTextLength(window) == 0) return true;
      Placement placement = new Placement();
      placement.Length = Marshal.SizeOf(typeof(Placement));
      if (!GetWindowPlacement(window, ref placement)) return true;
      long width = placement.Normal.Right - placement.Normal.Left;
      long height = placement.Normal.Bottom - placement.Normal.Top;
      if (width < 400 || height < 300 || width * height <= bestArea) return true;
      bestArea = width * height;
      best = window;
      return true;
    }, IntPtr.Zero);
    return best;
  }

  // SW_RESTORE would shrink a maximized window, so only a minimized one gets it.
  public static void Show(IntPtr window) {
    if (IsIconic(window)) ShowWindowAsync(window, 9);
    else if (!IsWindowVisible(window)) ShowWindowAsync(window, 5);
    SetForegroundWindow(window);
  }

  public static bool Shown(IntPtr window) { return IsWindowVisible(window) && !IsIconic(window); }
}
"@
$name = $env:ANTUMI_APP_PROCESS
$clock = [System.Diagnostics.Stopwatch]::StartNew()
while ($clock.ElapsedMilliseconds -lt 8000) {
  $ids = [int[]]@([System.Diagnostics.Process]::GetProcessesByName($name) | ForEach-Object { $_.Id })
  $window = [AntumiCheckinApp]::Find($ids, $false)
  if ($window -eq [IntPtr]::Zero -and $clock.ElapsedMilliseconds -ge 1500) { $window = [AntumiCheckinApp]::Find($ids, $true) }
  if ($window -ne [IntPtr]::Zero) {
    [AntumiCheckinApp]::Show($window)
    Start-Sleep -Milliseconds 250
    if ([AntumiCheckinApp]::Shown($window)) { [Console]::Out.Write('shown'); exit 0 }
  }
  Start-Sleep -Milliseconds 250
}
[Console]::Out.Write('no-window')
`

// Data goes in through the environment, never into the script. Null when it could not run.
function runPowerShell(script: string, env: Record<string, string>, timeout: number): Promise<string | null> {
  const root = process.env.SystemRoot
  const file = root ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout, env: { ...process.env, ...env } }, (error, stdout) => {
      resolve(error ? null : stdout.trim())
    })
  })
}

function registeredCommand(scheme: string): Promise<string | null> {
  return runPowerShell(COMMAND_SCRIPT, { ANTUMI_APP_SCHEME: scheme }, 5_000)
}

function fileExists(file: string): Promise<boolean> {
  return access(file).then(() => true, () => false)
}

function launchExecutable(executable: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(executable, [], { cwd: path.win32.dirname(executable), detached: true, stdio: 'ignore' })
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}

async function showAppWindow(executable: string): Promise<WindowOutcome> {
  const answer = await runPowerShell(SHOW_WINDOW_SCRIPT, { ANTUMI_APP_PROCESS: path.win32.basename(executable, path.win32.extname(executable)) }, 15_000)
  return answer === 'shown' || answer === 'no-window' ? answer : 'unknown'
}

export async function registeredExecutable(appUrl: string, deps: CheckinAppDeps = {}): Promise<string | null> {
  const scheme = schemeOfUrl(appUrl)
  const command = scheme && await (deps.registeredCommand ?? registeredCommand)(scheme)
  const executable = command ? executableOfCommand(command) : null
  return executable && await (deps.exists ?? fileExists)(executable) ? executable : null
}

// False when the user has to open the app themselves. The link is only for an app that could not be launched.
export async function openRegisteredApp(appUrl: string, deps: CheckinAppDeps = {}): Promise<boolean> {
  if ((deps.platform ?? process.platform) !== 'win32') return false
  const executable = await registeredExecutable(appUrl, deps)
  if (executable && await (deps.launch ?? launchExecutable)(executable)) {
    return await (deps.showWindow ?? showAppWindow)(executable) !== 'no-window'
  }
  if (!deps.openExternal) return false
  return deps.openExternal(appUrl).then(() => true, () => false)
}
