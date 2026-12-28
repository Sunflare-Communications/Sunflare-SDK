// Sonar SDK for Node.js, 0.2.0 (this file and the sonar-cli program, no packages). https://sunflare.me/docs/sonar-sdk
//
// What this computer is playing, in any app that shows up in the system's own media controls (Spotify, a browser,
// VLC...): the song, its cover, where it is, and the player's buttons, as they change. Windows 10 and 11, and Linux.
//
//   const { Sonar } = require('./sonar.js');
//   const sonar = new Sonar().start();
//   sonar.on('media', m => console.log(m ? `${m.title} by ${m.artist} (${m.appName})` : 'nothing plays'));
//   sonar.on('art', a => a.picture && fs.writeFileSync('cover', a.picture));
//   await sonar.press('next');
//
// It runs sonar-cli, which it looks for beside this file and in the SDK's own folders, and ends it with your program.
// Nothing goes over the network.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const VERSION = '0.2.0';
const BUTTONS = ['playpause', 'next', 'previous', 'shuffle', 'repeat'];

/** Where sonar-cli is: beside this file, or where the package and the SDK's download have it. null: not there, or none for this system. */
function findProgram() {
  // (Windows on ARM runs programs for x64 too)
  if (process.platform !== 'win32' && !(process.platform === 'linux' && process.arch === 'x64')) return null;
  const name = process.platform === 'win32' ? 'sonar-cli.exe' : 'sonar-cli';
  const folder = process.platform === 'win32' ? 'windows-x64' : 'linux-x64';
  const places = [path.join(__dirname, name), path.join(__dirname, folder, name), path.join(__dirname, '..', folder, name)]
    // in an Electron app packed with asar, programs only run from outside it (asarUnpack)
    .map(p => p.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2'));
  return places.find(p => fs.existsSync(p)) || null;
}

const apps = list => (Array.isArray(list) ? list : []).map(a => String(a).replace(/[\t\r\n]/g, ' ').trim()).filter(Boolean);

class Sonar extends EventEmitter {
  /**
   * @param {{ skip?: string[], art?: boolean, path?: string }} options skip: the players to pass over, by their `app`.
   *   art: whether to read covers (yes). path: where sonar-cli is, when it isn't beside this file.
   */
  constructor({ skip = [], art = true, path: program } = {}) {
    super();
    this._skip = apps(skip);
    this._art = art !== false;
    this._path = program || null;
    this._child = null;
    this._media = null;
    this._at = 0;
    this._presses = [];
  }

  /** What plays, or null: { playing, title, artist, album, app, appName, position, duration, rate, shuffle, repeat, can }. */
  get media() {
    return this._media;
  }

  /** Where the song is right now, in milliseconds: it moves on by itself between events. null when nothing plays. */
  get position() {
    const m = this._media;
    if (!m) return null;
    const at = m.position + (m.playing ? (performance.now() - this._at) * m.rate : 0);
    return Math.max(0, Math.round(m.duration > 0 ? Math.min(at, m.duration) : at));
  }

  /** Starts listening. */
  start() {
    if (this._child) return this;
    const program = this._path || findProgram();
    if (!program) throw new Error("sonar-cli isn't beside sonar.js or in the SDK's folders, or there's none for this system (it runs on Windows and on Linux x64). Give its place as { path }");
    const args = this._skip.flatMap(a => ['--skip', a]);
    if (this._art) args.push('--art');
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this._child = child;
    let rest = '', over = false;
    const end = err => {
      if (over) return;
      over = true;
      const ours = this._child === child;
      if (ours) this._child = null;
      for (const answer of this._presses.splice(0)) answer(false);
      this._media = null;
      // stop() was asked for; anything else is news
      if (ours) this.emit('end', err || null);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (this._child !== child) return;
        let said;
        try { said = JSON.parse(line); } catch (err) { continue; }
        this._heard(said);
      }
    });
    child.stdin.on('error', () => {});
    child.on('error', end);
    child.on('close', () => end(null));
    return this;
  }

  /** Stops listening. start() begins anew. */
  stop() {
    const child = this._child;
    this._child = null;
    this._media = null;
    for (const answer of this._presses.splice(0)) answer(false);
    // it ends by itself once its input is closed
    if (child) child.stdin.end();
  }

  /**
   * Presses a button of the player that's shown: 'playpause', 'next', 'previous', 'shuffle' (on or off) or 'repeat'
   * (round none, track, list).
   * @returns {Promise<boolean>} whether the player took it. What changed comes as a 'media' event.
   */
  press(button) {
    if (!BUTTONS.includes(button)) return Promise.reject(new TypeError(`press one of ${BUTTONS.join(', ')}`));
    if (!this._child) return Promise.resolve(false);
    return new Promise(resolve => {
      // answered in the order they're pressed
      this._presses.push(resolve);
      this._child.stdin.write(`press ${button}\n`);
    });
  }

  /** The players to pass over from now on, by their `app`, in place of the ones before. */
  skip(list) {
    this._skip = apps(list);
    if (this._child) this._child.stdin.write(`skip ${this._skip.join('\t')}\n`);
  }

  _heard(said) {
    switch (said.event) {
      case 'media': {
        const { event, ...media } = said;
        this._media = media;
        this._at = performance.now();
        this.emit('media', media);
        break;
      }
      case 'place':
        // nothing changed: only where it is, for `position`
        if (this._media) {
          this._media.position = said.position;
          this._at = performance.now();
        }
        break;
      case 'nothing':
        this._media = null;
        this.emit('media', null);
        break;
      case 'art':
        this.emit('art', { title: said.title, artist: said.artist, type: said.type, picture: said.data ? Buffer.from(said.data, 'base64') : null });
        break;
      case 'pressed': {
        const answer = this._presses.shift();
        if (answer) answer(said.taken);
        break;
      }
    }
  }
}

module.exports = { Sonar, VERSION, BUTTONS, findProgram };
