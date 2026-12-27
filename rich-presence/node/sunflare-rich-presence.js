// Sunflare Rich Presence SDK for Node.js, 0.1.0 (one file, no dependencies). https://sunflare.me/docs/rich-presence-sdk
// Copyright (c) 2026 Sunflare. Free to use in your own projects, free or paid. The terms are in LICENSE.txt at
// https://github.com/Sunflare-Communications/Sunflare-SDK/tree/main/rich-presence
//
// Tells Sunflare on the same computer what's going on in your game: a line or two about it, how full the party
// is, how long is left, and a Join button for the player's friends. Sunflare shows it to their friends with the game
// it already shows them playing.
//
//   const { RichPresence } = require('./sunflare-rich-presence.js');
//   const rp = new RichPresence({ clientId: 'your application id' }).start();
//   rp.setActivity({ details: 'Ranked, on Mirage', state: 'In a party', partySize: 2, partyMax: 5, startTimestamp: Date.now() });
//   rp.on('join', secret => { /* a friend pressed Join: take this player to them */ });
//
// It connects to Sunflare's own pipe (a named pipe on Windows, a socket in $XDG_RUNTIME_DIR elsewhere), keeps trying
// while Sunflare isn't running, and sends the latest activity again whenever it connects. Nothing here goes over the
// network.
'use strict';

const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');

const VERSION = '0.1.0';
const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const FRAME_MAX = 64 * 1024;
const TEXT_MAX = 128;
const PARTY_MAX = 10000;
const PICTURE_MAX = 300;
const RETRY_MS = 15000;

/** Where Sunflare listens, first to last. */
function endpoints() {
  const names = Array.from({ length: 10 }, (_, i) => `sunflare-ipc-${i}`);
  if (process.platform === 'win32') return names.map(n => `\\\\?\\pipe\\${n}`);
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
  return names.map(n => path.join(dir, n));
}

/** One message: its kind and its length (both 32-bit little-endian), then JSON. */
function encode(op, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const head = Buffer.alloc(8);
  head.writeUInt32LE(op, 0);
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

const text = v => (typeof v === 'string' && v.trim() ? v.trim().slice(0, TEXT_MAX) : undefined);
const count = v => (Number.isInteger(v) && v > 0 && v <= PARTY_MAX ? v : undefined);
const picture = v => (typeof v === 'string' && v.length <= PICTURE_MAX && /^https:\/\/\S+$/i.test(v) ? v : undefined);
const when = v => {
  const ms = v instanceof Date ? v.getTime() : v;
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined;
};

/**
 * What Sunflare is sent for an activity, from the one you give:
 * { details, state, startTimestamp, endTimestamp, partySize, partyMax, image, badge, joinSecret }.
 * Text is cut to 128 characters, times are ms since 1970 (or Dates), the party needs both numbers, pictures are
 * https:// links (up to 300 characters).
 */
function toWire(a) {
  if (!a) return null;
  const out = {};
  if (text(a.details)) out.details = text(a.details);
  if (text(a.state)) out.state = text(a.state);
  const start = when(a.startTimestamp), end = when(a.endTimestamp);
  if (start || end) out.timestamps = { ...(start && { start }), ...(end && { end }) };
  const size = count(a.partySize), max = count(a.partyMax);
  if (size && max && max >= size) out.party = { size: [size, max] };
  if (picture(a.image) || picture(a.badge)) out.assets = { ...(picture(a.image) && { large_image: a.image }), ...(picture(a.badge) && { small_image: a.badge }) };
  if (typeof a.joinSecret === 'string' && a.joinSecret && a.joinSecret.length <= TEXT_MAX) out.secrets = { join: a.joinSecret };
  return out;
}

class RichPresence extends EventEmitter {
  /**
   * @param {{ clientId: string, retryMs?: number, path?: string }} options clientId: your application's id from
   *   Sunflare's Developer Portal. retryMs: how long to wait before trying again while Sunflare isn't running (15 s).
   *   path: where to connect, in place of Sunflare's own pipe (for tests).
   */
  constructor({ clientId, retryMs = RETRY_MS, path: at } = {}) {
    super();
    const id = String(clientId || '');
    if (!/^([0-9a-f]{24}|\d{5,24})$/.test(id)) throw new TypeError("clientId is your application's id from Sunflare's Developer Portal");
    this.clientId = id;
    this._paths = at ? [at] : endpoints();
    this._retryMs = Math.max(100, Number(retryMs) || RETRY_MS);
    this._socket = null;
    this._ready = false;
    this._running = false;
    this._timer = null;
    this._activity = null;
    this._nonce = 0;
    this._waiting = new Map();
    this._joins = false;
    // a 'join' listener added later still gets the friends who press Join
    this.on('newListener', name => {
      if (name === 'join' && !this._joins) {
        this._joins = true;
        if (this._ready) this._command('SUBSCRIBE', undefined, 'ACTIVITY_JOIN').catch(() => {});
      }
    });
  }

  /** Whether Sunflare is listening right now. */
  get connected() {
    return this._ready;
  }

  /** Connects, and keeps connecting while Sunflare isn't running, until stop(). */
  start() {
    if (!this._running) {
      this._running = true;
      this._connect(0);
    }
    return this;
  }

  /** Lets go of Sunflare, and clears what it shows. */
  stop() {
    this._running = false;
    clearTimeout(this._timer);
    if (this._socket) {
      if (this._ready) this._socket.write(encode(OP.CLOSE, {}));
      this._socket.end();
      this._socket.destroy();
    }
    this._gone();
  }

  /**
   * What's going on in the game. Kept, and sent again whenever Sunflare connects.
   * @returns {Promise<boolean>} true once Sunflare has it, false when it isn't running (it gets it when it is).
   */
  setActivity(activity) {
    this._activity = toWire(activity || {});
    return this._send();
  }

  /** Nothing shown any more. */
  clearActivity() {
    this._activity = null;
    return this._send();
  }

  async _send() {
    if (!this._ready) return false;
    await this._command('SET_ACTIVITY', { pid: process.pid, activity: this._activity });
    return true;
  }

  _command(cmd, args, evt) {
    const nonce = String(++this._nonce);
    return new Promise((resolve, reject) => {
      if (!this._socket || !this._ready) return reject(new Error('Sunflare is not running'));
      this._waiting.set(nonce, { resolve, reject });
      this._socket.write(encode(OP.FRAME, { cmd, nonce, ...(args !== undefined && { args }), ...(evt && { evt }) }));
    });
  }

  _connect(i) {
    if (!this._running) return;
    if (i >= this._paths.length) {
      this._timer = setTimeout(() => this._connect(0), this._retryMs);
      if (this._timer.unref) this._timer.unref();
      return;
    }
    const socket = net.createConnection(this._paths[i]);
    let opened = false, buf = Buffer.alloc(0);
    socket.once('connect', () => {
      opened = true;
      this._socket = socket;
      socket.write(encode(OP.HANDSHAKE, { v: 1, client_id: this.clientId, sdk: `node/${VERSION}` }));
    });
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const op = buf.readUInt32LE(0), len = buf.readUInt32LE(4);
        if (len > FRAME_MAX) return socket.destroy();
        if (buf.length < 8 + len) break;
        let msg;
        try { msg = JSON.parse(buf.subarray(8, 8 + len).toString('utf8')); } catch (err) { return socket.destroy(); }
        buf = buf.subarray(8 + len);
        this._heard(op, msg, socket);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!opened) return this._connect(i + 1);
      if (this._socket === socket) this._socket = null;
      this._gone();
      if (this._running) {
        this._timer = setTimeout(() => this._connect(0), this._retryMs);
        if (this._timer.unref) this._timer.unref();
      }
    });
  }

  _heard(op, msg, socket) {
    if (op === OP.PING) return socket.write(encode(OP.PONG, msg));
    if (op === OP.CLOSE) {
      // a wrong id won't get better by trying again
      if (msg && msg.code === 4000) {
        this._running = false;
        const err = new Error(`Sunflare refused the client id: ${msg.message || 'Invalid Client ID'}`);
        // an 'error' nobody listens for would throw, and take the game down with it
        if (this.listenerCount('error')) this.emit('error', err);
        else console.warn(`[sunflare-rich-presence] ${err.message}`);
      }
      return socket.destroy();
    }
    if (op !== OP.FRAME || !msg) return;
    if (msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
      this._ready = true;
      this.emit('ready', msg.data || {});
      if (this._joins) this._command('SUBSCRIBE', undefined, 'ACTIVITY_JOIN').catch(() => {});
      if (this._activity) this._send().catch(() => {});
      return;
    }
    if (msg.cmd === 'DISPATCH' && msg.evt === 'ACTIVITY_JOIN') {
      if (msg.data && typeof msg.data.secret === 'string') this.emit('join', msg.data.secret);
      return;
    }
    const waiting = msg.nonce != null && this._waiting.get(String(msg.nonce));
    if (!waiting) return;
    this._waiting.delete(String(msg.nonce));
    if (msg.evt === 'ERROR') waiting.reject(new Error((msg.data && msg.data.message) || 'Sunflare refused that'));
    else waiting.resolve(msg.data);
  }

  _gone() {
    const was = this._ready;
    this._ready = false;
    for (const w of this._waiting.values()) w.reject(new Error('Sunflare went away'));
    this._waiting.clear();
    if (was) this.emit('disconnected');
  }
}

module.exports = { RichPresence, VERSION, endpoints, encode, toWire };
