'use strict';
/**
 * The "system" tool: what this PC is and what is plugged into it, so the model can build for and flash anything.
 * overview: OS, admin rights, CPU, RAM, GPU, drives. devices: USB devices, serial/COM ports, phones (adb/fastboot,
 * MTP), storage. toolchains: which build and flashing tools are installed (and where), so it installs what's missing.
 */
const { spawn } = require('child_process');

const TOOLS = ['git', 'node', 'npm', 'python', 'pip', 'winget', 'choco', 'scoop', 'adb', 'fastboot', 'esptool', 'esptool.py', 'arduino-cli',
  'dfu-util', 'STM32_Programmer_CLI', 'avrdude', 'platformio', 'pio', 'idf.py', 'cargo', 'rustc', 'go', 'dotnet', 'java', 'gradle', 'cmake',
  'ninja', 'make', 'gcc', 'clang', 'cl', 'msbuild', 'flutter', 'docker', 'wsl', 'ssh', 'ffmpeg', '7z', 'curl', 'gh'];

const PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$what = $env:DUET_SYS_WHAT
$o = [ordered]@{}
if ($what -match 'overview|all') {
  $os = Get-CimInstance Win32_OperatingSystem
  $cs = Get-CimInstance Win32_ComputerSystem
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $o.overview = [ordered]@{
    os = "$($os.Caption) $($os.Version)"; machine = $env:COMPUTERNAME; user = $env:USERNAME
    admin = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name
    ramGB = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1); freeRamGB = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
    gpu = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name })
    drives = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null } | ForEach-Object { "$($_.Name): $([math]::Round($_.Free/1GB))GB free of $([math]::Round(($_.Used+$_.Free)/1GB))GB" })
  }
}
if ($what -match 'devices|all') {
  $usb = Get-PnpDevice -PresentOnly | Where-Object { $_.Class -in 'USB','Ports','WPD','AndroidUsbDeviceClass','Image','HIDClass','DiskDrive','Bluetooth','Modem','USBDevice','libusbK USB Devices','libusb-win32 devices' -and $_.Status -eq 'OK' -and $_.FriendlyName -notmatch 'Root Hub|Host Controller|USB Hub|Composite Device|HID-compliant|USB Input Device|HID Keyboard|HID-Konform' } | Sort-Object FriendlyName -Unique
  $o.devices = [ordered]@{
    serialPorts = @([System.IO.Ports.SerialPort]::GetPortNames())
    usb = @($usb | ForEach-Object { "$($_.Class): $($_.FriendlyName) [$($_.InstanceId)]" } | Select-Object -First 60)
    removable = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2' | ForEach-Object { "$($_.DeviceID) $($_.VolumeName) $([math]::Round($_.Size/1GB,1))GB" })
  }
  if (Get-Command adb) { $o.devices.adb = (& adb devices -l 2>&1 | Out-String).Trim() }
  if (Get-Command fastboot) { $o.devices.fastboot = (& fastboot devices 2>&1 | Out-String).Trim() }
}
if ($what -match 'toolchains|all') {
  $t = [ordered]@{}
  foreach ($n in ($env:DUET_SYS_TOOLS -split ',')) { $c = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $t[$n] = $c.Source } }
  $o.toolchains = $t
}
$o | ConvertTo-Json -Depth 5 -Compress
`;

function gather(what = 'all', timeoutMs = 45000) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS],
      { windowsHide: true, env: { ...process.env, DUET_SYS_WHAT: what, DUET_SYS_TOOLS: TOOLS.join(',') } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split(/\r?\n/).pop())); } catch { resolve({ error: out.slice(-500) || 'no output' }); } });
    child.on('error', (e) => { clearTimeout(t); resolve({ error: e.message }); });
  });
}

function format(r) {
  if (r.error) return `Could not read system info: ${r.error}`;
  const out = [];
  if (r.overview) { const o = r.overview; out.push(`## This PC\n${o.os} · ${o.machine} · user ${o.user} · ${o.admin ? 'running as administrator' : 'not elevated'}\nCPU ${o.cpu} · RAM ${o.ramGB} GB (${o.freeRamGB} GB free) · GPU ${[].concat(o.gpu || []).join(', ')}\nDrives: ${[].concat(o.drives || []).join(' · ')}`); }
  if (r.devices) {
    const d = r.devices;
    out.push(`## Connected\nSerial/COM ports: ${[].concat(d.serialPorts || []).join(', ') || 'none'}\nRemovable drives: ${[].concat(d.removable || []).join(', ') || 'none'}` +
      (d.adb !== undefined ? `\nadb: ${d.adb}` : '\nadb: not installed (Android: winget install Google.PlatformTools)') +
      (d.fastboot !== undefined ? `\nfastboot: ${d.fastboot || 'no devices'}` : '') +
      `\nUSB and other devices:\n${[].concat(d.usb || []).map((x) => `- ${x}`).join('\n') || '- none'}`);
  }
  if (r.toolchains) {
    const have = Object.keys(r.toolchains);
    out.push(`## Toolchains\nInstalled: ${have.map((k) => `${k} (${r.toolchains[k]})`).join(', ') || 'none found'}\nNot found: ${TOOLS.filter((t) => !have.includes(t)).join(', ')}\n` +
      'Install what a job needs yourself (winget install <id> / pip install <pkg> / npm i -g <pkg>), then continue.');
  }
  return out.join('\n\n');
}

const SYSTEM_DEF = {
  name: 'system',
  description: 'See this PC and what is plugged into it before building for or flashing hardware: overview (OS, admin, CPU, RAM, GPU, drives), ' +
    'devices (USB devices, COM ports, phones via adb/fastboot, removable drives) and toolchains (which build/flash tools are installed and where). Default: all.',
  parameters: { type: 'object', properties: { what: { type: 'string', enum: ['all', 'overview', 'devices', 'toolchains'] } } },
};

function sysProvider(onResult = null) {
  return { id: 'system', defs: () => [SYSTEM_DEF], run: async (_n, a) => { const r = await gather(a.what || 'all'); onResult?.(r); return { output: format(r) }; } };
}

module.exports = { sysProvider, gather, format, SYSTEM_DEF, TOOLS };
