'use strict';
/** The "building-anything" skill: recipes the local model follows to build software and put it on hardware. */
const fs = require('fs');
const path = require('path');

const SKILL = `---
name: building-anything
description: "Build and ship anything from this PC: desktop and web software, Android/phone apps installed over USB or Wi-Fi, firmware flashed to ESP32/STM32/Arduino/flight controllers, scripts and services. Use for any build, install-to-device or flash request."
---

# Building anything

You are on the user's Windows PC with administrator rights and no step limit. Work in this loop:
look → \`plan set\` → think the step through → build → verify → \`plan update\`. Long work goes to \`job start\`.
Tools that are not in your declared list (\`system\`, \`duet_self_update\`, forged tools) are in your galaxy: \`galaxy use {tool, args}\`.
When a recipe here turns into steps you repeat (flash this board, push to this phone), \`galaxy forge\` it into a tool.

## 1. Look
- \`system\` (all) once: OS, admin, drives, connected devices, installed toolchains.
- \`list_dir\` / \`read_file\` the project. Ask the user only for what you cannot find out (which phone, which board, which repo).

## 2. Toolchains: install what is missing, then go on
| Need | Install (admin PowerShell) | Check |
|---|---|---|
| Android adb/fastboot | \`winget install --id Google.PlatformTools -e --accept-source-agreements --accept-package-agreements\` (then open a new shell or use the full path under \`%LOCALAPPDATA%\\Microsoft\\WinGet\\Packages\`) | \`adb version\` |
| Android builds | JDK 17: \`winget install EclipseAdoptium.Temurin.17.JDK\`; Android SDK command-line tools; or Flutter: \`winget install Google.Flutter\`… | \`java -version\` |
| ESP32 / ESP8266 | \`pip install esptool\` or PlatformIO \`pip install platformio\` | \`esptool version\` |
| Arduino / AVR | \`winget install ArduinoSA.CLI\`, then \`arduino-cli core install <core>\` | \`arduino-cli version\` |
| STM32 / flight controllers (DFU) | \`winget install dfu-util\` or STM32CubeProgrammer; Zadig for the WinUSB driver if the board shows as unknown | \`dfu-util -l\` |
| Python / Node / Git / CMake | \`winget install Python.Python.3.12\`, \`OpenJS.NodeJS.LTS\`, \`Git.Git\`, \`Kitware.CMake\` | \`--version\` |
| Rust / Go / .NET | \`winget install Rustlang.Rustup\`, \`GoLang.Go\`, \`Microsoft.DotNet.SDK.8\` | |
After a winget install the PATH of an already running shell is stale: use the full path, or refresh with
\`$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')\`.

## 3. Recipes
**Phone (Android) over USB**: the user enables Developer options → USB debugging and accepts the PC's key on the phone. \`adb devices -l\` shows it.
Install an app: \`adb install -r app.apk\`. Copy files: \`adb push <file> /sdcard/Download/\`. Shell: \`adb shell <cmd>\`. Wi-Fi: \`adb tcpip 5555\` then \`adb connect <phone-ip>:5555\`.
Build an APK: Gradle (\`./gradlew assembleDebug\` in a \`job\`), Flutter (\`flutter build apk\`), or a web app wrapped as a PWA.
Flash (unlocked bootloader only): \`adb reboot bootloader\`, \`fastboot devices\`, \`fastboot flash <partition> <img>\`. Say which device and image before flashing.

**iPhone**: installing self-built apps needs a Mac/Xcode or a signing service; from Windows you can build web apps/PWAs and copy files (iTunes/Apple Devices file sharing). Tell the user plainly.

**ESP32**: port from \`system devices\` (COMx). \`esptool --port COMx chip_id\`, then \`esptool --port COMx write_flash 0x0 firmware.bin\`, or \`pio run -t upload\`. Open the serial monitor in a \`job\` to confirm it boots.

**Arduino**: \`arduino-cli board list\`, \`arduino-cli compile --fqbn <fqbn> <sketch>\`, \`arduino-cli upload -p COMx --fqbn <fqbn> <sketch>\`.

**STM32 / Betaflight / KISS flight controllers**: enter DFU (boot button while plugging in), \`dfu-util -l\`, \`dfu-util -a 0 -s 0x08000000:leave -D firmware.bin\` (convert .hex with \`arm-none-eabi-objcopy -O binary\` if needed). Back up the config first (CLI \`diff all\` over serial).

**Desktop software**: pick the stack that fits (Python, Node/Electron, .NET, Rust), scaffold, write the code, run its tests, package it (pyinstaller, electron-builder, dotnet publish, cargo build --release) and run the result.

**SD cards / USB drives**: \`system devices\` lists removable drives. Double-check the drive letter and size before writing an image; never touch C: or the drive Duet runs from.

**Duet itself**: follow the updating-duet skill: edit the source in the playground, \`duet_self_update\` playground_test, playground_live, then promote.

## 4. Verify and report
Run the thing for real (app opens, phone shows the app, board boots and talks on serial). Then report what you built, where it is, the commands you ran with their results, and anything the user must do by hand (accept a USB prompt, press a boot button).
`;

function installSkill(brainDir) {
  try {
    const file = path.join(brainDir, 'skills', 'building-anything', 'SKILL.md');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === SKILL) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SKILL, 'utf8');
  } catch { /* next start */ }
}

module.exports = { installSkill, SKILL };
