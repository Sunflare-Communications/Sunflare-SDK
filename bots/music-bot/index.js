// Sunflare music bot: !play <song or YouTube URL> in any text channel joins
// your current voice channel and streams the audio there for everyone.
//
// Run: node index.js
// Env: SUNFLARE_BOT_TOKEN (required)
//      SUNFLARE_API_URL (default https://api.sflr.cloud/v2), or the older
//      SUNFLARE_BASE_URL (a site root like http://localhost:3000)
//      BOT_PREFIX (default !), YTDLP_PATH / FFMPEG_PATH if those aren't on PATH (see README.md)

const SunflareBot = require('../sunflare-bot');
const VoiceClient = require('./voice-client');
const youtube = require('./youtube');

const token = process.env.SUNFLARE_BOT_TOKEN;
if (!token) { console.error('Set SUNFLARE_BOT_TOKEN'); process.exit(1); }

const bot = new SunflareBot(token, {
  apiUrl: process.env.SUNFLARE_API_URL || undefined,
  baseUrl: process.env.SUNFLARE_BASE_URL || undefined,
  prefix: process.env.BOT_PREFIX || '!',
});
const P = bot.prefix;

const ALONE_LEAVE_MS = 60 * 1000;     // everyone else left the channel
const IDLE_LEAVE_MS = 5 * 60 * 1000;  // queue ran out and nobody queued more

// One player per server — each tracks its own voice connection, queue, and
// what's currently playing, since a bot can be doing this in several
// servers at once.
const players = new Map(); // serverId -> Player

function formatTime(sec) {
  if (sec == null || !Number.isFinite(sec)) return '?';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(s).padStart(2, '0');
}

class Player {
  constructor(serverId) {
    this.serverId = serverId;
    this.voice = new VoiceClient(bot.user._id, token, bot.apiUrl);
    this.voice.on('error', err => console.error(`[voice ${serverId}]`, err.message));
    // A moderator's "Disconnect"/kick/timeout/ban only tears down the
    // WebRTC side (see voice-client.js) — without this, ensureJoined()'s
    // "already in this channel" check would keep believing it's still
    // connected, silently no-op-ing every !play after, while ffmpeg keeps
    // transcoding into a room nobody's receiving in.
    this.voice.on('forceDisconnected', () => {
      this._reset();
      this._announce('Disconnected from voice.');
    });
    // A moderator's "Move To" — playback just keeps going once the peer
    // connections re-settle in the new room; only the bookkeeping needs to
    // follow so ensureJoined()/!queue/!skip stay pointed at the right room.
    this.voice.on('forceMoved', ({ channelId, channelName }) => {
      this.channelId = channelId;
      this._announce(`Moved to ${channelName ? `**${channelName}**` : 'a different channel'}, still playing.`);
    });
    this.voice.on('participants', ids => this._onParticipants(ids));
    this.queue = [];            // [{ query, requestedBy }]
    this.current = null;        // what youtube.play() returned, plus requestedBy
    this.loading = null;        // the query being downloaded right now
    this.channelId = null;
    this.textChannelId = null;  // where to post "Now playing" etc.
    // Bumped by stop/disconnect. A download that finishes after either
    // checks it and throws its result away instead of starting to play into
    // a channel the bot already left.
    this.generation = 0;
    this.aloneSince = null;
    this.idleTimer = null;
  }

  async ensureJoined(voiceChannelId, textChannelId, bitrate) {
    this.textChannelId = textChannelId;
    if (this.channelId === voiceChannelId) return;
    await this.voice.joinChannel(voiceChannelId, { bitrate, serverId: this.serverId });
    this.channelId = voiceChannelId;
    this.aloneSince = null;
  }

  enqueue(item) {
    this.queue.push(item);
    clearTimeout(this.idleTimer);
    if (!this.current && !this.loading) this._playNext();
  }

  async _playNext() {
    const item = this.queue.shift();
    if (!item) {
      this.current = null;
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (!this.current && !this.loading && this.channelId) this.stop().then(() => this._announce('Nothing left to play, so I left voice.'));
      }, IDLE_LEAVE_MS);
      return;
    }
    const gen = this.generation;
    this.loading = item.query;
    let playing;
    try {
      playing = await youtube.play(this.voice, item.query);
    } catch (err) {
      this.loading = null;
      if (gen !== this.generation) return;
      this._announce(`Couldn't play **${item.query}**: ${err.message}`);
      this._playNext();
      return;
    }
    this.loading = null;
    if (gen !== this.generation) { playing.stop(); return; } // stopped while it was downloading
    this.current = { ...playing, requestedBy: item.requestedBy };
    this._announce(`Now playing: **${playing.title}**${playing.duration ? ` (${formatTime(playing.duration)})` : ''}`);
    playing.donePromise
      .catch(err => this._announce(`Playback error: ${err.message}`))
      .finally(() => {
        if (gen !== this.generation || (this.current && this.current.donePromise !== playing.donePromise)) return;
        this.current = null;
        this._playNext();
      });
  }

  skip() {
    if (this.current) this.current.stop(); // donePromise's finally() advances the queue
    return !!this.current;
  }

  async stop() {
    this._reset();
    await this.voice.leave();
  }

  _reset() {
    this.generation++;
    this.queue = [];
    clearTimeout(this.idleTimer);
    if (this.current) this.current.stop();
    this.current = null;
    this.loading = null;
    this.channelId = null;
    this.aloneSince = null;
  }

  // Leaves once nobody else has been in the channel for a minute, instead
  // of playing to an empty room until the queue runs out.
  _onParticipants(ids) {
    if (!this.channelId) return;
    if (ids.length) { this.aloneSince = null; return; }
    if (!this.aloneSince) { this.aloneSince = Date.now(); return; }
    if (Date.now() - this.aloneSince >= ALONE_LEAVE_MS) {
      this.stop().then(() => this._announce('Everyone left, so I did too.')).catch(() => {});
    }
  }

  _announce(text) {
    if (this.textChannelId) bot.sendMessage(this.textChannelId, text).catch(() => {});
  }
}

function getPlayer(serverId) {
  if (!players.has(serverId)) players.set(serverId, new Player(serverId));
  return players.get(serverId);
}

async function findAuthorVoiceChannel(serverId, authorId) {
  const presence = await bot.getVoicePresence(serverId);
  for (const [channelId, users] of Object.entries(presence)) {
    if (users.some(u => String(u.userId) === String(authorId))) return channelId;
  }
  return null;
}

// Every command below needs a server (voice is per server); in a DM they
// just explain that. Errors become a reply instead of an unhandled
// rejection, which Node turns into a crash that takes every server's
// playback down with it.
function serverCommand(name, handler, options) {
  bot.command(name, async (msg, args, rest) => {
    if (!msg.channelId) return msg.reply('Use me in a server text channel, not a DM.');
    const serverId = msg.serverId || bot.getChannelServerId(msg.channelId);
    if (!serverId) return;
    try {
      await handler(msg, getPlayer(serverId), args, rest, serverId);
    } catch (err) {
      console.error(`[bot] ${P}${name} failed`, err);
      msg.reply(`Something went wrong: ${err.message}`).catch(() => {});
    }
  }, options);
}

serverCommand('play', async (msg, player, args, query, serverId) => {
  if (!query) return msg.reply(`Usage: \`${P}play <song name or YouTube URL>\``);
  const voiceChannelId = await findAuthorVoiceChannel(serverId, msg.authorId);
  if (!voiceChannelId) return msg.reply('Join a voice channel first.');
  if (player.channelId && player.channelId !== voiceChannelId && (player.current || player.loading)) {
    return msg.reply("I'm already playing in another voice channel here. Join that one, or `" + P + "stop` me first.");
  }
  try {
    const channels = await bot.getChannels(serverId);
    const bitrate = (channels.find(c => c.id === voiceChannelId) || {}).bitrate;
    await player.ensureJoined(voiceChannelId, msg.channelId, bitrate);
  } catch (err) {
    return msg.reply(`Couldn't join voice: ${err.message}`);
  }
  const busy = !!(player.current || player.loading);
  player.enqueue({ query, requestedBy: msg.displayName || msg.author });
  if (busy) msg.reply(`Queued at #${player.queue.length}: **${query}**`).catch(() => {});
  else msg.react('🎶').catch(() => {});
}, { aliases: ['p'], description: 'Play a song, or add it to the queue' });

serverCommand('skip', async (msg, player) => {
  if (!player.skip()) return msg.reply(player.loading ? 'Still loading that one, give it a second.' : 'Nothing is playing.');
  msg.react('⏭️').catch(() => {});
}, { aliases: ['s', 'next'], description: 'Skip the current song' });

serverCommand('stop', async (msg, player) => {
  if (!player.channelId) return msg.reply("I'm not in voice.");
  await player.stop();
  msg.reply('Stopped and left voice.').catch(() => {});
}, { aliases: ['leave', 'disconnect'], description: 'Clear the queue and leave voice' });

serverCommand('queue', async (msg, player) => {
  const lines = [];
  if (player.current) lines.push(`Now playing: **${player.current.title}**`);
  else if (player.loading) lines.push(`Loading: **${player.loading}**`);
  player.queue.slice(0, 15).forEach((item, i) => lines.push(`${i + 1}. ${item.query} (from ${item.requestedBy})`));
  if (player.queue.length > 15) lines.push(`...and ${player.queue.length - 15} more`);
  msg.reply(lines.length ? lines.join('\n') : 'The queue is empty.').catch(() => {});
}, { aliases: ['q'], description: 'Show what is playing and queued' });

serverCommand('np', async (msg, player) => {
  const c = player.current;
  if (!c) return msg.reply(player.loading ? `Loading **${player.loading}**...` : 'Nothing is playing.');
  const elapsed = (Date.now() - c.startedAt) / 1000;
  msg.reply(`Now playing: **${c.title}** [${formatTime(elapsed)} / ${formatTime(c.duration)}]${c.requestedBy ? `, requested by ${c.requestedBy}` : ''}${c.url ? `\n${c.url}` : ''}`).catch(() => {});
}, { aliases: ['nowplaying'], description: 'Show the current song' });

serverCommand('remove', async (msg, player, args) => {
  const n = Number(args[0]);
  if (!Number.isInteger(n) || n < 1 || n > player.queue.length) return msg.reply(`Usage: \`${P}remove <number from ${P}queue>\``);
  const [removed] = player.queue.splice(n - 1, 1);
  msg.reply(`Removed **${removed.query}** from the queue.`).catch(() => {});
}, { description: 'Remove a queued song by its number' });

serverCommand('clear', async (msg, player) => {
  const count = player.queue.length;
  player.queue = [];
  msg.reply(count ? `Cleared ${count} queued song${count === 1 ? '' : 's'}.` : 'The queue was already empty.').catch(() => {});
}, { description: 'Clear the queue (the current song keeps playing)' });

bot.command('help', msg => {
  const lines = bot.commands.map(c => `\`${P}${c.name}\`${c.aliases.length ? ` (${c.aliases.map(a => P + a).join(', ')})` : ''}: ${c.description}`);
  msg.reply(lines.join('\n')).catch(() => {});
}, { description: 'List these commands' });

bot.on('ready', ({ realtime }) => {
  console.log(`Music bot logged in as ${bot.user.username} (${realtime ? 'realtime' : 'polling'})`);
});

bot.on('error', err => console.error('[bot]', err.message));

// Last-resort safety net: Node terminates the process on an unhandled
// rejection/exception by default, and an EventEmitter listener (like the
// 'message' handler above) running async code is exactly the kind of place
// one can slip through even the try/catch above (e.g. a throw from a timer
// or event callback elsewhere). Logging and staying up beats the bot
// silently disappearing until someone notices and restarts it by hand.
process.on('unhandledRejection', err => console.error('[bot] unhandled rejection', err));
process.on('uncaughtException', err => console.error('[bot] uncaught exception', err));

// Leave voice cleanly on Ctrl+C / a service stop, so the bot doesn't sit in
// everyone's call list until the server notices it's gone.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await Promise.race([Promise.all([...players.values()].map(p => p.stop().catch(() => {}))), new Promise(r => setTimeout(r, 3000))]);
    bot.destroy();
    process.exit(0);
  });
}

bot.login().catch(err => {
  console.error('Could not log in:', err.message);
  process.exit(1);
});
