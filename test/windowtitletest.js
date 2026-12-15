'use strict';
// The main window title still said "Duet" / "Administrator: Duet", the original Duet's name, so Alt+Tab and the taskbar
// could not tell the two apart. It must be "Duet Matrix", with the "Administrator: " prefix kept when elevated.
// Run: node test/windowtitletest.js
const fs = require('fs'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
const create = main.slice(main.indexOf('function createWindow()'), main.indexOf('function createWindow()') + 2500);
const titleLine = (create.match(/^\s*title: .*$/m) || [''])[0].trim();
ok(/isElevated\(\) \? 'Administrator: Duet Matrix' : 'Duet Matrix'/.test(titleLine), 'createWindow title is Duet Matrix, or Administrator: Duet Matrix when elevated (' + titleLine + ')');
const admin = main.slice(main.indexOf('function markAsAdmin('), main.indexOf('function markAsAdmin(') + 600);
ok(/w\.setTitle\('Administrator: Duet Matrix'\)/.test(admin), 'the admin page-title handler keeps Administrator: Duet Matrix');
ok(/<title>Duet Matrix<\/title>/.test(html), 'index.html <title> is Duet Matrix (the page title replaces the window title once loaded)');
ok(!/Administrator: Duet'/.test(main), 'no window title still says Administrator: Duet');
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
