'use strict';
// Who this build is. "Duet Matrix" installs and runs beside the original Duet: its own name, data folder
// (%APPDATA%\Duet Matrix; Electron keeps the single-instance lock there too), taskbar id, installer id, uninstall
// entry, shortcuts and update channel. The original Duet's data (%APPDATA%\Duet) is only ever read, by the import.
const path = require('path');
const os = require('os');

const NAME = 'Duet Matrix';
const APP_ID = 'com.hyperdrive13.duetmatrix'; // = build/electron-builder.json appId (test/appidtest.js checks)
const ORIGINAL_NAME = 'Duet';
const UPDATE_CHANNEL = 'matrix';              // electron-updater reads matrix.yml, never the original's latest.yml
const roaming = () => process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

module.exports = {
  NAME, APP_ID, ORIGINAL_NAME, UPDATE_CHANNEL,
  dataDir: () => path.join(roaming(), NAME),
  originalDataDir: () => path.join(roaming(), ORIGINAL_NAME),
};
