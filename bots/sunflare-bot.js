// Sunflare bot SDK for Node.js, 1.0.0 (one file, no dependencies, Node 18+). https://sunflare.me/docs/bots
// Copyright (c) 2026 Sunflare. Free to use in your own projects, free or paid. The terms are in LICENSE.txt at
// https://github.com/Sunflare-Communications/Sunflare-SDK/tree/main/bots
//
//   const SunflareBot = require('./sunflare-bot');
//   const bot = new SunflareBot(process.env.SUNFLARE_BOT_TOKEN);
//   bot.on('ready', () => console.log(`Logged in as ${bot.user.username}`));
//   bot.command('ping', msg => msg.reply('Pong!'));
//   bot.on('message', msg => { if (!msg.isMe && msg.mentionsMe) msg.reply('You called?'); });
//   bot.login();
//
// Messages arrive over Sunflare's realtime socket, the same one the app uses.
// Node 22+ has the WebSocket it needs built in; on older Node, install the
// `ws` package, or the bot falls back to polling. Like the app, every socket
// event only says "this channel changed": the bot then re-reads that channel
// through the normal REST route, so channel permissions stay enforced in one
// place, on the server. While the socket is down, the bot polls instead and
// switches back once it reconnects, so nothing is lost, only delayed.
//
// Watches every text channel and DM (1:1 and group) the bot can read. A bot
// added to a new server, or DMed for the first time, picks it up right away.

const EventEmitter = require('events');

const DEFAULT_API_URL = 'https://api.sflr.cloud/v2';
// GET .../messages returns the newest 200. A shorter page is the whole
// history, which is what lets a deleted message be told apart from one that
// scrolled out of the page (see _processMessages).
const MESSAGE_PAGE_SIZE = 200;
const HEARTBEAT_MS = 25000;        // presence: 60s without one reads as offline
const HEARTBEAT_ACK_MS = 15000;    // no echo within this = dead socket
const LIVE_LIST_REFRESH_MS = 5 * 60 * 1000; // server/channel list, while events flow
const SUB_ACK_TIMEOUT_MS = 6000;
const POLL_SPACING_MS = 125;       // fallback polling stays under ~8 requests/s
// The most one socket can subscribe to (the server's own limit). Channels
// past the cap are polled instead.
const MAX_SUB_SERVERS = 200;
const MAX_SUB_CHANNELS = 1000;

class SunflareAPIError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'SunflareAPIError';
    this.status = status;
    this.code = data && data.code;
    this.retryAfterSec = data && data.retryAfterSec;
  }
}

function webSocketImpl() {
  // The built-in one (Node 22+) accepts { headers }, which is how the token
  // rides the handshake; the `ws` package takes the same options.
  if (typeof WebSocket === 'function') return WebSocket;
  try { return require('ws'); } catch (err) { return null; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What 'message' / 'messageUpdate' hand you. Plain data plus a few
// shortcuts that act on the same conversation.
const messageMethods = {
  reply(content) {
    const body = typeof content === 'string' ? { text: content } : { ...content };
    body.replyTo = this.id;
    return this.dmId ? this._bot.sendDmMessage(this.dmId, body) : this._bot.sendMessage(this.channelId, body);
  },
  send(content) {
    return this.dmId ? this._bot.sendDmMessage(this.dmId, content) : this._bot.sendMessage(this.channelId, content);
  },
  react(emoji) { return this._bot.react(this._where(), this.id, emoji); },
  unreact(emoji) { return this._bot.unreact(this._where(), this.id, emoji); },
  edit(text) { return this.dmId ? this._bot.editDmMessage(this.dmId, this.id, text) : this._bot.editMessage(this.channelId, this.id, text); },
  delete() { return this.dmId ? this._bot.deleteDmMessage(this.dmId, this.id) : this._bot.deleteMessage(this.channelId, this.id); },
  _where() { return this.dmId ? { dmId: this.dmId } : { channelId: this.channelId }; },
};
for (const key of Object.keys(messageMethods)) Object.defineProperty(messageMethods, key, { enumerable: false });

class SunflareBot extends EventEmitter {
  constructor(token, options = {}) {
    super();
    if (!token || !String(token).includes('.')) throw new Error('token must be the full "<botId>.<secret>" string shown when the bot was created');
    this.token = String(token).trim();
    // apiUrl is the API root. baseUrl is the older option: a site root like
    // https://sunflare.me or http://localhost:3000, with the API under /api.
    this.baseUrl = options.baseUrl ? String(options.baseUrl).replace(/\/+$/, '') : null;
    this.apiUrl = String(options.apiUrl || (this.baseUrl ? this.baseUrl + '/api' : DEFAULT_API_URL)).replace(/\/+$/, '');
    this.prefix = options.prefix === undefined ? '!' : options.prefix;
    this.respondToBots = !!options.respondToBots; // commands from other bots are ignored unless set
    this.useRealtime = options.realtime !== false;
    this.pollInterval = options.pollInterval || options.messagePollInterval || 2000;
    this.listPollInterval = options.listPollInterval || 30000; // server/channel list, while polling
    this.user = null;

    this._targets = new Map();         // `${scope}:${id}` -> target (see _target)
    this._servers = new Map();         // serverId -> server, from the last list refresh
    this._channelServerId = new Map(); // channelId -> serverId
    this._commands = new Map();        // name or alias -> command
    this._uncheckedSaid = new Set();   // `${name} ${permission}` already reported (_unchecked)
    this._pressHandlers = [];          // [id or RegExp, handler] (onPress)
    this._since = Infinity;            // server time (ms); only messages from then on count as new
    this._clock = null;                // { serverMs, localMs } from the login response's Date header
    this._ws = null;
    this._socketOpen = false;
    this._channelsLive = false;        // the server acked our channel subscription, so no channel polling
    this._hbAcks = false;              // this server echoes heartbeats (newer servers do)
    this._everConnected = false;
    this._reconnectDelay = 1000;
    this._timers = new Set();
    this._lastListRefresh = 0;
    this._lastChannelEventAt = new Map(); // serverId -> when a 'ch' for one of its channels last arrived
    this._serverRefreshAt = new Map();    // serverId -> when its channel list was last re-read
    this._svPending = new Set();          // servers with a "new channel?" check already queued
    this._polling = false;
    this._destroyed = false;
  }

  // ---- lifecycle ----

  async login() {
    this.user = await this._fetchProfile();
    await this.registerCommands();
    await this._refreshTargets();
    let live = false;
    if (this.useRealtime && webSocketImpl()) live = await this._connectSocket(true);
    // Messages count from here: anything older was history before the bot
    // was ready, the same line the old "baseline" drew, just by time instead
    // of by whatever each conversation happened to contain.
    this._since = this._serverNow();
    this._every(() => this._pollTick(), this.pollInterval);
    this._every(() => this._maybeRefreshList(), 15000);
    // Without the socket there's no heartbeat either; this keeps the bot
    // showing as online in member lists all the same.
    this._every(() => { if (!this._socketOpen) this._request('POST', '/presence/heartbeat', {}).catch(() => {}); }, HEARTBEAT_MS);
    if (!this._socketOpen) this._request('POST', '/presence/heartbeat', {}).catch(() => {});
    this.emit('ready', { realtime: live });
    return this.user;
  }

  destroy() {
    this._destroyed = true;
    for (const t of this._timers) { clearInterval(t); clearTimeout(t); }
    this._timers.clear();
    if (this._ws) { try { this._ws.close(); } catch (err) { /* already closed */ } }
    this._ws = null;
  }

  // ---- commands ----

  // bot.command('roll', (msg, args) => msg.reply(...), { description, aliases, options })
  // runs for "!roll 2d6" (see options.prefix), and for "/roll 2d6" picked
  // from the list members see as they type "/" (Bot Commands): login() tells
  // the server the commands, with options [{ name, description, required }]
  // as the hints. args are the words after the name; the third argument is
  // the same text unsplit; msg.command.options has them by option name.
  // slash: false keeps one out of the "/" list. permission: 'banMembers' (any
  // permission name) shows it only to members who have it, and only they can
  // run it; Sunflare checks that, so such a command runs from the "/" list
  // alone, never from the prefix, and only when the message says Sunflare
  // checked that permission (msg.command.permission). A server from before
  // command permissions, or a list changed in the Developer Portal since login,
  // doesn't, and the bot reports it on 'error' instead of running it.
  command(name, handler, options = {}) {
    const permission = options.permission ? String(options.permission) : '';
    if (permission && options.slash === false) throw new Error(`${name}: a command that needs a permission has to be in the "/" list, where Sunflare checks it`);
    const cmd = {
      name: String(name).toLowerCase(), handler, description: options.description || '', aliases: (options.aliases || []).map(a => String(a).toLowerCase()),
      options: (options.options || []).map(o => ({ name: String(o.name).toLowerCase(), description: o.description || '', required: !!o.required })), slash: options.slash !== false, permission,
    };
    [cmd.name, ...cmd.aliases].forEach(n => this._commands.set(n, cmd));
    return this;
  }

  get commands() {
    return [...new Set(this._commands.values())].map(({ name, description, aliases }) => ({ name, description, aliases }));
  }

  // The "/" list the server shows members (PUT /bots/me/commands). A server
  // from before Bot Commands answers 404 or 503, which is fine: "!" still works,
  // though not for a command that needs a permission. One from before command
  // permissions keeps the list but not a command's permission (its answer says
  // what it kept): everyone sees that command, and it won't run (_runCommand).
  // Either is said now (_unchecked) rather than at first use.
  async registerCommands() {
    const list = [...new Set(this._commands.values())].filter(c => c.slash && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(c.name))
      .map(c => ({ name: c.name, description: c.description, options: c.options, ...(c.permission ? { permission: c.permission } : {}) }));
    let kept;
    try { kept = await this._request('PUT', '/bots/me/commands', { commands: list }); }
    catch (err) {
      if (!(err && (err.status === 404 || err.status === 503))) { this.emit('error', err); return; }
      for (const c of list.filter(c => c.permission)) this._unchecked(c, 'this server has no "/" list, where such a command runs from');
      return;
    }
    const keptList = kept && Array.isArray(kept.commands) ? kept.commands : [];
    for (const c of list.filter(c => c.permission)) {
      if (!keptList.some(k => k && k.name === c.name && k.permission === c.permission)) this._unchecked(c, `this server didn't keep its permission, so every member sees /${c.name} in the "/" list`);
    }
  }

  // A command that needs a permission Sunflare didn't check: said once on
  // 'error', and only to a bot that listens, so members sending it can't stop it
  _unchecked(cmd, why) {
    const key = `${cmd.name} ${cmd.permission}`;
    if (this._uncheckedSaid.has(key)) return;
    this._uncheckedSaid.add(key);
    if (this.listenerCount('error')) this.emit('error', new Error(`/${cmd.name} needs ${cmd.permission}, but ${why}; it won't run until Sunflare checks that permission for it`));
  }

  // ---- REST ----

  async getServers() {
    return (await this._request('GET', '/servers')).servers;
  }

  async getChannels(serverId) {
    const data = await this._request('GET', `/servers/${serverId}/channels`);
    data.channels.forEach(ch => this._channelServerId.set(ch.id, serverId));
    return data.channels;
  }

  // Which server a channel belongs to, for any channel the bot has seen.
  getChannelServerId(channelId) {
    return this._channelServerId.get(channelId);
  }

  async getMembers(serverId) {
    return (await this._request('GET', `/servers/${serverId}/members`)).members;
  }

  // A user's profile card data, by username.
  async getUser(username) {
    return this._request('GET', `/users/${encodeURIComponent(username)}/profile`);
  }

  // Its own emoji, from the Emojis tab of its page in the Developer Portal: [{ id, name, url, text }], where text is
  // <:name:id>, what shows one in a message.
  async getEmoji() {
    const data = await this._request('GET', '/emoji/mine');
    return (data.emoji || []).map(e => ({ id: e.id, name: e.name, url: e.url, text: `<:${e.name}:${e.id}>` }));
  }

  // Who's connected to each voice channel in a server, not just channels
  // this bot has joined (e.g. to find the channel a command's author is in).
  // Returns { [channelId]: [{userId, username, displayName, avatarUrl}] }.
  async getVoicePresence(serverId) {
    return (await this._request('GET', `/servers/${serverId}/voice-presence`)).presence;
  }

  async getDms() {
    return (await this._request('GET', '/dms')).dms;
  }

  async getMessages(channelId) {
    const data = await this._request('GET', `/channels/${channelId}/messages`);
    return data.messages.map(m => this._message(m, 'channel', channelId));
  }

  async getDmMessages(dmId) {
    const data = await this._request('GET', `/dms/${dmId}/messages`);
    return data.messages.map(m => this._message(m, 'dm', dmId));
  }

  // content: a string, or { text, replyTo } where replyTo is a message id.
  async sendMessage(channelId, content) {
    const msg = await this._request('POST', `/channels/${channelId}/messages`, this._messageBody(content));
    return this._message(msg, 'channel', channelId);
  }

  async sendDmMessage(dmId, content) {
    const msg = await this._request('POST', `/dms/${dmId}/messages`, this._messageBody(content));
    return this._message(msg, 'dm', dmId);
  }

  // Opens (or finds) the 1:1 DM with someone. Returns { id, username, displayName }.
  async openDm(username) {
    const dm = await this._request('POST', '/dms', { username });
    this._target('dm', dm.id);
    return dm;
  }

  async sendToUser(username, content) {
    const dm = await this.openDm(username);
    return this.sendDmMessage(dm.id, content);
  }

  // text, or { text, components } (Bot Buttons and Menus: leave components out to keep the rows, [] to take them off)
  async editMessage(channelId, messageId, content) {
    return this._request('PATCH', `/channels/${channelId}/messages/${messageId}`, this._editBody(content));
  }

  // bot.onPress('vote-yes', press => press.replyPrivately('Counted')): a press of a button (or a pick from a menu) on
  // one of this bot's messages whose id is that, or matches it when it's a RegExp. Every press is also a 'press' event.
  onPress(id, handler) {
    this._pressHandlers.push([id, handler]);
    return this;
  }

  // Words only the member who pressed sees, by the press's id: from a press event, or a COMPONENT_USED event
  // webhook's data.press.id (no login needed). Up to three times in the 15 minutes after the press.
  async replyToPress(pressId, text) {
    return this._request('POST', `/bots/me/presses/${encodeURIComponent(String(pressId))}/reply`, { text });
  }

  _onPress(ev) {
    // in a DM or a group: dmId, and no channelId or serverId
    const dm = ev.dm ? String(ev.dm) : null;
    const press = {
      id: ev.id, channelId: dm ? null : ev.ch, serverId: dm ? null : ev.sv, dmId: dm, messageId: ev.m, componentId: ev.c, values: ev.v || [],
      user: { _id: ev.u && ev.u.id, id: ev.u && ev.u.id, username: (ev.u && ev.u.username) || '', displayName: (ev.u && ev.u.displayName) || '' },
      // a message there, as a reply to the one pressed
      reply: content => { const body = typeof content === 'string' ? { text: content, replyTo: ev.m } : { replyTo: ev.m, ...content }; return dm ? this.sendDmMessage(dm, body) : this.sendMessage(ev.ch, body); },
      // words only the member who pressed sees, up to three times in the next 15 minutes
      replyPrivately: text => this.replyToPress(ev.id, text),
      // the message pressed, changed (its rows too, when given)
      update: content => (dm ? this.editDmMessage(dm, ev.m, content) : this.editMessage(ev.ch, ev.m, content)),
    };
    this.emit('press', press);
    for (const [match, handler] of this._pressHandlers) {
      if (typeof match === 'string' ? match === press.componentId : match instanceof RegExp && match.test(press.componentId)) {
        Promise.resolve().then(() => handler(press)).catch(err => this.emit('error', err));
      }
    }
  }

  async deleteMessage(channelId, messageId) {
    return this._request('DELETE', `/channels/${channelId}/messages/${messageId}`);
  }

  // as editMessage
  async editDmMessage(dmId, messageId, content) {
    return this._request('PATCH', `/dms/${dmId}/messages/${messageId}`, this._editBody(content));
  }

  async deleteDmMessage(dmId, messageId) {
    return this._request('DELETE', `/dms/${dmId}/messages/${messageId}`);
  }

  // where: a channel id, or { channelId } / { dmId }. The server's reaction
  // route toggles, so these check the result and flip back if needed.
  async react(where, messageId, emoji) { return this._setReaction(where, messageId, emoji, true); }
  async unreact(where, messageId, emoji) { return this._setReaction(where, messageId, emoji, false); }

  // Shows "<bot> is typing..." for a few seconds.
  async sendTyping(where) {
    const { scope, id } = this._resolveWhere(where);
    return this._request('POST', `/${scope === 'dm' ? 'dms' : 'channels'}/${id}/typing`, {});
  }

  // Only needed for a conversation the bot didn't pick up on its own; every
  // text channel and DM it can read is watched automatically.
  watchChannel(channelId) { this._target('channel', channelId).manual = true; this._resubscribeSoon(); }
  watchDm(dmId) { this._target('dm', dmId).manual = true; }
  unwatchChannel(channelId) { this._targets.delete(`channel:${channelId}`); this._resubscribeSoon(); }
  unwatchDm(dmId) { this._targets.delete(`dm:${dmId}`); }

  // ---- internals: requests ----

  async _request(method, path, body, attempt = 1) {
    let res;
    try {
      res = await fetch(this.apiUrl + path, {
        method,
        headers: { Authorization: `Bot ${this.token}`, 'Content-Type': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (err) {
      // A network blip: reads are safe to repeat once, writes aren't.
      if (method === 'GET' && attempt < 2) { await sleep(1000); return this._request(method, path, body, attempt + 1); }
      throw err;
    }
    let data = null;
    try { data = await res.json(); } catch (err) { /* empty body */ }
    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get('retry-after')) || (data && data.retryAfterSec) || attempt;
      await sleep(Math.min(wait, 30) * 1000);
      return this._request(method, path, body, attempt + 1);
    }
    if (!res.ok) throw new SunflareAPIError((data && data.error) || `HTTP ${res.status} ${method} ${path}`, res.status, data);
    return data;
  }

  // Who the token belongs to. With baseUrl (the site root), /profile is
  // asked for there, which every server version answers; api.sflr.cloud/v2
  // reaches the same route as /api/profile.
  async _fetchProfile() {
    const url = this.baseUrl ? this.baseUrl + '/profile' : this.apiUrl + '/profile';
    const res = await fetch(url, { headers: { Authorization: `Bot ${this.token}`, Accept: 'application/json' } });
    let data = null;
    try { data = await res.json(); } catch (err) { /* empty body */ }
    if (!res.ok) throw new SunflareAPIError((data && data.error) || `HTTP ${res.status} GET /profile`, res.status, data);
    // Message times are the server's clock; the Date header pins ours to it,
    // so a bot machine whose clock is off doesn't skip or replay messages.
    const serverMs = Date.parse(res.headers.get('date') || '');
    this._clock = Number.isFinite(serverMs) ? { serverMs, localMs: Date.now() } : null;
    return data;
  }

  _serverNow() {
    return this._clock ? this._clock.serverMs + (Date.now() - this._clock.localMs) : Date.now();
  }

  _editBody(content) {
    return typeof content === 'string' ? { text: content } : { text: content.text, ...(content.components !== undefined ? { components: content.components } : {}) };
  }

  _messageBody(content) {
    if (typeof content === 'string') return { text: content };
    const { text, replyTo, replyToId, components } = content || {};
    return { text, replyToId: replyToId || replyTo || undefined, ...(components ? { components } : {}) };
  }

  _resolveWhere(where) {
    if (typeof where === 'string') return { scope: 'channel', id: where };
    if (where && where.dmId) return { scope: 'dm', id: where.dmId };
    if (where && where.channelId) return { scope: 'channel', id: where.channelId };
    throw new Error('expected a channel id, { channelId }, or { dmId }');
  }

  async _setReaction(where, messageId, emoji, on) {
    const { scope, id } = this._resolveWhere(where);
    const path = `/${scope === 'dm' ? 'dms' : 'channels'}/${id}/messages/${messageId}/reactions`;
    const mine = r => (r.reactions || []).some(x => x.emoji === emoji && x.reactedByMe);
    let result = await this._request('POST', path, { emoji });
    if (mine(result) !== on) result = await this._request('POST', path, { emoji });
    return result.reactions;
  }

  // ---- internals: what's being watched ----

  _target(scope, id, extra = {}) {
    const key = `${scope}:${id}`;
    let t = this._targets.get(key);
    if (!t) {
      t = { key, scope, id, serverId: null, manual: false, overflow: false, seen: new Map(), fetching: null, dirty: false };
      this._targets.set(key, t);
    }
    if (extra.serverId) t.serverId = extra.serverId;
    return t;
  }

  // Re-reads the server, channel, and DM lists: picks up anything new and
  // forgets what the bot can no longer see (kicked, channel deleted).
  async _refreshTargets() {
    this._lastListRefresh = Date.now();
    const servers = await this.getServers();
    const wanted = new Set();
    const nextServers = new Map();
    for (const server of servers) {
      let channels;
      try { channels = await this.getChannels(server.id); } catch (err) {
        if (err.status === 403 || err.status === 404) continue;
        throw err;
      }
      nextServers.set(server.id, server);
      this._serverRefreshAt.set(server.id, Date.now());
      for (const ch of channels) {
        if (ch.type !== 'text') continue;
        wanted.add(`channel:${ch.id}`);
        this._target('channel', ch.id, { serverId: server.id });
      }
    }
    for (const dm of await this.getDms()) {
      wanted.add(`dm:${dm.id}`);
      this._target('dm', dm.id);
    }
    for (const [key, t] of this._targets) {
      if (!wanted.has(key) && !t.manual) this._targets.delete(key);
    }
    this._servers = nextServers;
    this._resubscribeSoon();
  }

  // One server's channels, after activity hinted at a channel the bot isn't
  // watching yet (a new one, most likely). Throttled per server.
  async _refreshServer(serverId) {
    const last = this._serverRefreshAt.get(serverId) || 0;
    if (Date.now() - last < 15000) return;
    this._serverRefreshAt.set(serverId, Date.now());
    let channels;
    try { channels = await this.getChannels(serverId); } catch (err) {
      if (err.status === 403 || err.status === 404) { this._forgetServer(serverId); return; }
      throw err;
    }
    const current = new Set(channels.filter(ch => ch.type === 'text').map(ch => ch.id));
    for (const id of current) this._target('channel', id, { serverId });
    for (const [key, t] of this._targets) {
      if (t.scope === 'channel' && t.serverId === serverId && !current.has(t.id) && !t.manual) this._targets.delete(key);
    }
    this._resubscribeSoon();
  }

  _forgetServer(serverId) {
    this._servers.delete(serverId);
    for (const [key, t] of this._targets) if (t.serverId === serverId && !t.manual) this._targets.delete(key);
    this._resubscribeSoon();
  }

  _maybeRefreshList() {
    const every = this._channelsLive ? LIVE_LIST_REFRESH_MS : this.listPollInterval;
    if (Date.now() - this._lastListRefresh < every) return;
    this._refreshTargets().catch(err => this.emit('error', err));
  }

  // ---- internals: reading conversations ----

  // Coalesced per conversation: an event that lands mid-read just means
  // "read once more when done", however many arrive.
  _fetch(t) {
    if (t.fetching) { t.dirty = true; return t.fetching; }
    t.fetching = (async () => {
      try {
        do {
          t.dirty = false;
          await this._readTarget(t);
        } while (t.dirty && !this._destroyed && this._targets.get(t.key) === t);
      } catch (err) {
        this.emit('error', err);
      } finally {
        t.fetching = null;
      }
    })();
    return t.fetching;
  }

  async _readTarget(t) {
    let data;
    try {
      data = await this._request('GET', t.scope === 'dm' ? `/dms/${t.id}/messages` : `/channels/${t.id}/messages`);
    } catch (err) {
      // Lost access (kicked, channel deleted, left the group): stop watching
      // instead of failing on every read from now on.
      if ((err.status === 403 || err.status === 404) && !t.manual) {
        this._targets.delete(t.key);
        this._resubscribeSoon();
        return;
      }
      throw err;
    }
    this._processMessages(t, data.messages || []);
  }

  // Diffs one read of a conversation against what this target has seen:
  // new messages (created since login), edits, and deletions. Tracking ids
  // rather than "the last message I saw" is what keeps a deleted message
  // from making the whole page look new again.
  _processMessages(t, list) {
    const ids = new Set();
    const fresh = [];
    const edited = [];
    for (const raw of list) {
      ids.add(raw.id);
      const createdMs = Date.parse(raw.createdAt);
      const prev = t.seen.get(raw.id);
      if (!prev) {
        t.seen.set(raw.id, { createdMs, editedAt: raw.editedAt || null });
        if (createdMs >= this._since) fresh.push(raw);
      } else if ((raw.editedAt || null) !== prev.editedAt) {
        prev.editedAt = raw.editedAt || null;
        edited.push(raw);
      }
    }
    // A full page only covers its own time span; anything older than its
    // first message may just have scrolled out, so only a short page (the
    // whole history) proves an older message is really gone.
    const complete = list.length < MESSAGE_PAGE_SIZE;
    const pageStart = list.length ? Date.parse(list[0].createdAt) : -Infinity;
    const deleted = [];
    for (const [id, info] of t.seen) {
      if (ids.has(id)) continue;
      if (complete || info.createdMs >= pageStart) { deleted.push(id); t.seen.delete(id); }
    }
    if (t.seen.size > 400) {
      const oldest = [...t.seen.entries()].sort((a, b) => a[1].createdMs - b[1].createdMs).slice(0, t.seen.size - 300);
      oldest.forEach(([id]) => t.seen.delete(id));
    }

    const where = t.scope === 'dm' ? { dmId: t.id } : { channelId: t.id, serverId: t.serverId || this._channelServerId.get(t.id) };
    for (const raw of fresh) {
      const msg = this._message(raw, t.scope, t.id);
      this.emit('message', msg);
      this._runCommand(msg);
    }
    for (const raw of edited) this.emit('messageUpdate', this._message(raw, t.scope, t.id));
    for (const id of deleted) this.emit('messageDelete', { id, ...where });
  }

  _message(raw, scope, targetId) {
    const msg = Object.create(messageMethods);
    Object.defineProperty(msg, '_bot', { value: this });
    const me = this.user && this.user.username;
    return Object.assign(msg, {
      id: raw.id,
      channelId: scope === 'channel' ? targetId : undefined,
      dmId: scope === 'dm' ? targetId : undefined,
      serverId: scope === 'channel' ? this._channelServerId.get(targetId) : undefined,
      author: raw.author,
      authorId: raw.authorId,
      displayName: raw.displayName,
      avatarUrl: raw.avatarUrl,
      isBot: !!raw.isBot,
      type: raw.type || 'text',
      text: raw.text || '',
      attachments: raw.attachments || [],
      replyTo: raw.replyTo || null,
      reactions: raw.reactions || [],
      createdAt: raw.createdAt,
      editedAt: raw.editedAt || null,
      command: raw.command || null, // Bot Commands: { botId, name, args, options } when it's a "/" one
      isMe: !!(this.user && String(raw.authorId) === String(this.user._id)),
      // The same @username rule the server uses to notify people.
      mentionsMe: !!(me && new RegExp(`@${escapeRegExp(me)}(?![A-Za-z0-9_])`, 'i').test(raw.text || '')),
    });
  }

  _runCommand(msg) {
    if (!this._commands.size || msg.isMe || (msg.isBot && !this.respondToBots)) return;
    // "/roll 20" for this bot (the server says whose it is)
    if (msg.command) {
      const cmd = this.user && String(msg.command.botId) === String(this.user._id) && this._commands.get(msg.command.name);
      if (!cmd) return;
      // One that needs a permission: only when Sunflare says it checked that one for whoever sent it
      if (cmd.permission && msg.command.permission !== cmd.permission) {
        this._unchecked(cmd, `Sunflare didn't check that for whoever sent it (a server from before command permissions, or the list was changed in the Developer Portal)`);
        return;
      }
      const rest = msg.text.trim().replace(/^\/\S+\s*/, '');
      Promise.resolve().then(() => cmd.handler(msg, msg.command.args || [], rest)).catch(err => this.emit('error', err));
      return;
    }
    if (!this.prefix) return;
    const text = msg.text.trim();
    if (!text.startsWith(this.prefix)) return;
    const body = text.slice(this.prefix.length);
    const name = (body.match(/^\S+/) || [''])[0];
    const cmd = this._commands.get(name.toLowerCase());
    if (!cmd || cmd.permission) return; // one that needs a permission runs from the "/" list, where Sunflare checked it
    const rest = body.slice(name.length).trim();
    Promise.resolve()
      .then(() => cmd.handler(msg, rest ? rest.split(/\s+/) : [], rest))
      .catch(err => this.emit('error', err));
  }

  // The fallback: reads conversations on a timer whenever events aren't
  // covering them (no socket, or a server too old to take a bot's channel
  // list, in which case only DMs come in as events).
  async _pollTick() {
    if (this._destroyed || this._polling) return;
    const due = [...this._targets.values()].filter(t => !this._socketOpen || (t.scope === 'channel' && (!this._channelsLive || t.overflow)));
    if (!due.length) return;
    this._polling = true;
    try {
      for (const t of due) {
        if (this._destroyed) return;
        await this._fetch(t);
        if (due.length > 8) await sleep(POLL_SPACING_MS);
      }
    } finally {
      this._polling = false;
    }
  }

  // ---- internals: the realtime socket ----

  // Resolves true once the server has acknowledged the channel list (events
  // cover everything), false if it can't (no socket, or an older server).
  _connectSocket(first) {
    const WS = webSocketImpl();
    return new Promise(resolve => {
      let settled = false;
      const settle = live => { if (!settled) { settled = true; resolve(live); } };
      let ws;
      try {
        ws = new WS(this.apiUrl.replace(/^http/i, 'ws') + '/realtime', { headers: { Authorization: `Bot ${this.token}` } });
      } catch (err) {
        this.emit('debug', `realtime unavailable: ${err.message}`);
        settle(false);
        return;
      }
      this._ws = ws;
      let ackTimer = null;
      let hbTimer = null;
      let hbWait = null;
      ws.onopen = () => {
        this._socketOpen = true;
        this._reconnectDelay = 1000;
        this._sendSub();
        hbTimer = setInterval(() => {
          this._send({ t: 'hb' });
          if (this._hbAcks && !hbWait) hbWait = setTimeout(() => { try { ws.close(); } catch (err) { /* gone */ } }, HEARTBEAT_ACK_MS);
        }, HEARTBEAT_MS);
        this._send({ t: 'hb' });
        // An older server ignores a bot's channel list without a word;
        // channels then stay on polling and only DMs arrive as events.
        ackTimer = setTimeout(() => settle(false), SUB_ACK_TIMEOUT_MS);
      };
      ws.onmessage = e => {
        let ev;
        try { ev = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data)); } catch (err) { return; }
        if (!ev || typeof ev.t !== 'string') return;
        if (ev.t === 'hb') { this._hbAcks = true; clearTimeout(hbWait); hbWait = null; return; }
        if (ev.t === 'subbed') {
          const wasLive = this._channelsLive;
          this._channelsLive = true;
          clearTimeout(ackTimer);
          // The server checks a capped number of new channels a minute; the
          // rest get checked when the list is sent again.
          if (ev.limited) this._after(() => this._sendSub(), 61000);
          // A reconnect: anything sent while the socket was down and after
          // the last poll would otherwise wait for that channel's next event.
          if (!wasLive && this._everConnected) this._catchUp();
          this._everConnected = true;
          settle(true);
          return;
        }
        this._onEvent(ev);
      };
      ws.onerror = () => { /* followed by onclose */ };
      ws.onclose = e => {
        clearTimeout(ackTimer);
        clearInterval(hbTimer);
        clearTimeout(hbWait);
        if (this._ws === ws) this._ws = null;
        this._socketOpen = false;
        this._channelsLive = false;
        settle(false);
        if (this._destroyed) return;
        this.emit('debug', `realtime closed (${e && e.code}); polling until it's back`);
        const delay = this._reconnectDelay;
        this._reconnectDelay = Math.min(this._reconnectDelay * 2, 30000);
        this._after(() => { if (!this._destroyed) this._connectSocket(false); }, delay);
      };
    });
  }

  _send(obj) {
    if (!this._ws || !this._socketOpen) return;
    try { this._ws.send(JSON.stringify(obj)); } catch (err) { /* closing; onclose reconnects */ }
  }

  _sendSub() {
    const channels = [...this._targets.values()].filter(t => t.scope === 'channel');
    channels.forEach((t, i) => { t.overflow = i >= MAX_SUB_CHANNELS; });
    this._send({
      t: 'sub',
      serverIds: [...this._servers.keys()].slice(0, MAX_SUB_SERVERS),
      channelIds: channels.filter(t => !t.overflow).map(t => t.id),
    });
  }

  _resubscribeSoon() {
    if (this._subTimer) return;
    this._subTimer = this._after(() => { this._subTimer = null; this._sendSub(); }, 300);
  }

  _onEvent(ev) {
    if (ev.t === 'ch') {
      const t = this._targets.get(`channel:${ev.id}`);
      if (!t) return;
      if (t.serverId) this._lastChannelEventAt.set(t.serverId, Date.now());
      this._fetch(t);
    } else if (ev.t === 'dm') {
      if (ev.typing) return;
      // A brand-new DM shows up here first: watch it and read it now.
      this._fetch(this._target('dm', ev.id));
    } else if (ev.t === 'sv') {
      if (!this._servers.has(ev.id)) {
        // Added to a server: re-read the lists (throttled like any refresh).
        if (Date.now() - this._lastListRefresh > 3000) this._refreshTargets().catch(err => this.emit('error', err));
        return;
      }
      // Activity somewhere in a known server. If no watched channel of it
      // reported in, it came from one the bot isn't watching yet. One
      // pending check per server, however busy it is.
      if (this._svPending.has(ev.id)) return;
      this._svPending.add(ev.id);
      this._after(() => {
        this._svPending.delete(ev.id);
        if (Date.now() - (this._lastChannelEventAt.get(ev.id) || 0) > 3000) this._refreshServer(ev.id).catch(err => this.emit('error', err));
      }, 1500);
    } else if (ev.t === 'vp') {
      this.emit('voiceStateUpdate', { serverId: ev.id });
    } else if (ev.t === 'call') {
      this.emit('dmCall', { dmId: ev.id });
    } else if (ev.t === 'press') {
      this._onPress(ev);
    }
    // 'act' and 'fr' are notifications and friend requests, which are for people.
  }

  async _catchUp() {
    for (const t of [...this._targets.values()]) {
      if (this._destroyed) return;
      await this._fetch(t);
      await sleep(POLL_SPACING_MS);
    }
  }

  // ---- internals: timers ----

  _every(fn, ms) {
    const id = setInterval(() => { Promise.resolve().then(fn).catch(err => this.emit('error', err)); }, ms);
    this._timers.add(id);
    return id;
  }

  _after(fn, ms) {
    const id = setTimeout(() => { this._timers.delete(id); fn(); }, ms);
    this._timers.add(id);
    return id;
  }
}

// Event webhooks (the Developer Portal's Webhooks tab): true if a POST to your endpoint really came from Sunflare.
// rawBody is the request's body as it arrived (a Buffer or string, before any JSON parsing), headers its headers
// (Node's lower-case object, or a fetch Headers), publicKey the hex key the portal shows. Signed the way Discord signs
// its webhooks: Ed25519 over X-Signature-Timestamp followed by the body. One more than five minutes old is refused too.
//   app.post('/sunflare/events', express.raw({ type: 'application/json' }), (req, res) => {
//     if (!SunflareBot.verifyEvent(req.body, req.headers, PUBLIC_KEY)) return res.status(401).end();
//     const msg = JSON.parse(req.body); // type 0: the PING a new address gets; type 1: msg.event.type and .data
//     res.status(204).end();
//   });
const ED25519_SPKI = '302a300506032b6570032100'; // an Ed25519 public key's DER, before its 32 bytes
SunflareBot.verifyEvent = function verifyEvent(rawBody, headers, publicKey, { maxAgeSeconds = 300, now = Date.now() } = {}) {
  const header = name => String((headers && (typeof headers.get === 'function' ? headers.get(name) : (headers[name] || headers[name.replace(/(^|-)([a-z])/g, (m, d, c) => d + c.toUpperCase())]))) || '');
  const signature = header('x-signature-ed25519');
  const timestamp = header('x-signature-timestamp');
  if (!/^[0-9a-f]{128}$/i.test(signature) || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(String(publicKey || ''))) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > maxAgeSeconds) return false;
  const crypto = require('crypto');
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(ED25519_SPKI + publicKey, 'hex'), format: 'der', type: 'spki' });
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody == null ? '' : rawBody));
    return crypto.verify(null, Buffer.concat([Buffer.from(timestamp), body]), key, Buffer.from(signature, 'hex'));
  } catch (err) { return false; }
};

SunflareBot.SunflareAPIError = SunflareAPIError;
module.exports = SunflareBot;
