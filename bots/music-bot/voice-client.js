// Joins a Sunflare voice channel as a bot and sends one shared audio track to
// every other participant. The app runs group calls through an SFU, but it
// still answers a direct (mesh) connection from anyone who offers one; that's
// the bridge older app builds use too (see 'sfu-hello' in public/app.html).
// So a bot is just another mesh peer: one RTCPeerConnection per person in the
// room, running the exact same "perfect negotiation" dance the browser
// client does (politeness decided the same way, by comparing user ids) or the
// two sides will occasionally glare and never connect.
//
// There's no browser here, so the peer connections are real WebRTC via
// werift (a pure-JS/TS implementation — no native build step, unlike wrtc).

const { RTCPeerConnection, MediaStreamTrack, RTCRtpCodecParameters } = require('werift');
const EventEmitter = require('events');

const RTC_CONFIG_FALLBACK = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const OPUS_PAYLOAD_TYPE = 111; // matches what Sunflare's browser client negotiates (a=rtpmap:111 opus/48000)
const SIGNAL_POLL_MS = 700;
const PARTICIPANTS_POLL_MS = 2000;

// Signals with no peer to negotiate with, or nothing a send-only bot needs.
// Each must stop here: anything unknown is treated as a peer signal and
// stands up a connection to its sender (the 'sfu-hello' bridge relies on
// exactly that).
const IGNORED_SIGNALS = new Set([
  'force-mute', 'force-deafen', 'video-kind-init', 'track-on', 'track-off', 'call-declined', 'soundboard',
  'sfu-assign', 'sfu-offer', 'sfu-answer', 'turn-migrate', 'session-superseded',
]);
// "The server moved or removed you." They don't say which call, but the
// server takes the bot out of that call before sending them, so the call the
// bot is no longer listed in is the one they're about.
const ROOM_SIGNALS = new Set(['force-disconnect', 'force-move', 'gateway-migrate']);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeRequest(token, apiUrl) {
  return async function request(method, path, body) {
    const res = await fetch(apiUrl + path, {
      method,
      headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (err) { /* empty body */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `HTTP ${res.status} ${method} ${path}`);
      err.status = res.status;
      err.code = data && data.code;
      throw err;
    }
    return data;
  };
}

// Voice signals are queued per user, not per call, and reading the queue
// empties it. A bot playing in several servers at once must therefore drain
// it in exactly one place and hand each signal to the call it belongs to;
// each VoiceClient draining it separately stole the others' offers.
class SignalHub {
  constructor(request) {
    this.request = request;
    this.clients = new Set();
    this.timer = null;
    this.busy = false;
  }

  add(client) {
    this.clients.add(client);
    if (!this.timer) this.timer = setInterval(() => this.poll(), SIGNAL_POLL_MS);
  }

  remove(client) {
    this.clients.delete(client);
    if (!this.clients.size && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const data = await this.request('GET', '/voice/signal/poll');
      for (const sig of data.signals || []) await this.route(sig);
    } catch (err) {
      /* transient; the next poll picks up where this left off */
    } finally {
      this.busy = false;
    }
  }

  async route(sig) {
    const clients = [...this.clients].filter(c => c.roomId);
    if (!clients.length || IGNORED_SIGNALS.has(sig.type)) return;
    if (ROOM_SIGNALS.has(sig.type)) {
      for (const c of clients) {
        if (clients.length === 1 || !(await c.stillInRoom())) await c.handleRoomSignal(sig);
      }
      return;
    }
    const from = String(sig.from);
    let owner = clients.find(c => c.peers.has(from) || c.participantIds.has(from));
    if (!owner && clients.length > 1) {
      // Someone who joined since the last participants check.
      await Promise.all(clients.map(c => c.refreshParticipants().catch(() => {})));
      owner = clients.find(c => c.participantIds.has(from));
    }
    if (!owner && clients.length === 1) owner = clients[0];
    if (owner) await owner.handlePeerSignal(sig);
  }
}
const hubs = new Map(); // `${apiUrl} ${token}` -> SignalHub

class VoiceClient extends EventEmitter {
  // apiUrl is the bot's API root (bot.apiUrl in sunflare-bot.js), e.g.
  // https://api.sflr.cloud/v2 or https://sunflare.me/api.
  constructor(botUserId, token, apiUrl) {
    super();
    this.botUserId = String(botUserId);
    this.apiUrl = String(apiUrl).replace(/\/+$/, '');
    this.request = makeRequest(token, this.apiUrl);
    const hubKey = `${this.apiUrl} ${token}`;
    if (!hubs.has(hubKey)) hubs.set(hubKey, new SignalHub(this.request));
    this.hub = hubs.get(hubKey);
    this.roomId = null;
    this.serverId = null;
    this.mode = null; // 'channel' | 'dm'
    this.bitrate = 64000; // bps — the joined channel's configured bitrate; see joinChannel()
    this.rtcConfig = RTC_CONFIG_FALLBACK; // refreshed from /voice/rtc-config in joinChannel()
    this.peers = new Map();  // peerId -> { pc, neg, audioTx, lastOfferSeq }
    this.participantIds = new Set(); // everyone else in the call, as of the last check
    this._participantsTimer = null;
    // Mirrors app.html's offerSignalSeq/lastOfferSeq: a signal can be
    // delivered twice (the fast path, then the poll fallback), so offers
    // carry a number and a stale duplicate is dropped. One counter for the
    // whole process is fine; it only has to grow per sender.
    this._offerSignalSeq = 0;
    // Sent with the counter: a page counts a new run's offers from 1 again instead of dropping them as stale (the app's offerPageId).
    this._offerPageId = Math.random().toString(36).slice(2, 10);
  }

  _roomBase() {
    return this.mode === 'dm' ? `/dms/${this.roomId}/call` : `/voice/${this.roomId}`;
  }

  // options: { bitrate, serverId }. A bare number is the bitrate (older
  // callers). serverId lets the bot tell which call a moderator acted on
  // when it's in several at once.
  async joinChannel(channelId, options = {}) {
    const opts = typeof options === 'number' ? { bitrate: options } : (options || {});
    if (this.roomId) await this.leave();
    this.roomId = channelId;
    this.mode = 'channel';
    this.serverId = opts.serverId || null;
    this.bitrate = opts.bitrate || 64000;
    // TURN credentials (if any are configured) can't be hardcoded — fetch
    // fresh each join, same fallback-on-failure behavior as app.html.
    try {
      const cfg = await this.request('GET', '/voice/rtc-config');
      this.rtcConfig = (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) ? { iceServers: cfg.iceServers } : RTC_CONFIG_FALLBACK;
    } catch (err) {
      this.rtcConfig = RTC_CONFIG_FALLBACK;
    }
    let data;
    try {
      data = await this._postJoin();
    } catch (err) {
      this.roomId = null;
      this.mode = null;
      throw err;
    }
    this.participantIds = new Set((data.participants || []).map(p => String(p.userId)));
    this.participantIds.forEach(id => this._connectToPeer(id));
    this.hub.add(this);
    this._participantsTimer = setInterval(() => this.refreshParticipants().catch(() => {}), PARTICIPANTS_POLL_MS);
    this.emit('joined', channelId);
    this.emit('participants', [...this.participantIds]);
  }

  // A 409 wrong_home means the join reached a voice server that doesn't
  // hold this call; going back through the router reaches the one that does
  // (postVoiceJoin in app.html does the same).
  async _postJoin() {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.request('POST', `${this._roomBase()}/join`, {});
      } catch (err) {
        if (err.code !== 'wrong_home' || attempt >= 5) throw err;
        await sleep(250 * attempt);
      }
    }
  }

  async leave() {
    if (this._participantsTimer) clearInterval(this._participantsTimer);
    this._participantsTimer = null;
    this.hub.remove(this);
    // Per-peer try/catch: one already-closing connection throwing must not
    // stop the rest from being closed, or abort leave() before it clears
    // this.roomId (async, so the whole call is otherwise one throw away
    // from becoming an unhandled rejection up in index.js).
    for (const [, peer] of this.peers) {
      try { peer.pc.close(); } catch (err) { /* already closing/closed */ }
    }
    this.peers.clear();
    this.participantIds = new Set();
    if (this.roomId) {
      try { await this.request('POST', `${this._roomBase()}/leave`); } catch (err) { /* best effort */ }
    }
    this.roomId = null;
    this.mode = null;
  }

  // Feed one already-Opus-encoded RTP packet to every connected peer — see
  // youtube.js, which gets these straight from ffmpeg's own RTP muxer rather
  // than hand-rolling audio encoding/packetization.
  broadcastRtp(rtpPacket) {
    for (const [, peer] of this.peers) {
      if (!peer.audioTx) continue;
      const packet = rtpPacket.clone();
      packet.header.payloadType = OPUS_PAYLOAD_TYPE;
      peer.audioTx.sender.track.writeRtp(packet);
    }
  }

  async refreshParticipants() {
    if (!this.roomId) return;
    const roomId = this.roomId;
    const data = await this.request('GET', `${this._roomBase()}/participants`);
    if (this.roomId !== roomId) return; // left or moved while this was in flight
    const ids = new Set((data.participants || []).map(p => String(p.userId)));
    this.participantIds = ids;
    for (const [peerId, peer] of this.peers) {
      if (!ids.has(peerId)) {
        try { peer.pc.close(); } catch (err) { /* already closed */ }
        this.peers.delete(peerId);
      }
    }
    ids.forEach(id => this._connectToPeer(id));
    this.emit('participants', [...ids]);
  }

  // Whether the server still lists this bot in its call. Only answerable
  // for a server voice channel whose server is known; otherwise assumed.
  async stillInRoom() {
    if (!this.roomId) return false;
    if (this.mode !== 'channel' || !this.serverId) return true;
    try {
      const { presence } = await this.request('GET', `/servers/${this.serverId}/voice-presence`);
      return ((presence || {})[this.roomId] || []).some(u => String(u.userId) === this.botUserId);
    } catch (err) {
      return true;
    }
  }

  _isPolite(peerId) {
    return this.botUserId < String(peerId); // identical rule to isPolite() in public/app.html — both sides must agree
  }

  _connectToPeer(peerId) {
    peerId = String(peerId);
    if (peerId === this.botUserId) return null;
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({
      ...this.rtcConfig,
      codecs: {
        // fmtp baked into the codec definition itself, rather than string-
        // patched into the SDP after createOffer()/createAnswer() (which is
        // how public/app.html's boostOpusAudio() does it for real browsers):
        // werift 0.24.4's setLocalDescription hard-rejects an offer whose
        // SDP doesn't exactly match the last created offer, so any post-hoc
        // edit to an offer throws (InvalidModificationError) and the offer
        // is never sent — silently breaking negotiation any time the bot is
        // the one that ends up offering (i.e. whenever it joins a channel
        // that already has someone in it). Answers aren't restricted this
        // way, which is why this only ever surfaced for offers. Setting
        // `parameters` here means createOffer()/createAnswer() both emit
        // the boosted fmtp natively, so nothing needs patching afterward.
        audio: [new RTCRtpCodecParameters({
          mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: OPUS_PAYLOAD_TYPE,
          parameters: `minptime=10;useinbandfec=1;maxaveragebitrate=${this.bitrate};stereo=1`
        })],
        video: []
      }
    });
    const neg = { polite: this._isPolite(peerId), makingOffer: false, ignoreOffer: false };

    const track = new MediaStreamTrack({ kind: 'audio' });
    const audioTx = pc.addTransceiver(track, { direction: 'sendonly' });
    try {
      const params = audioTx.sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = this.bitrate;
      audioTx.sender.setParameters(params);
    } catch (err) { /* RTP-level cap unsupported here — the SDP-level maxaveragebitrate hint above still applies */ }

    // Standard property-assignment callbacks (onX, lowercase) — NOT werift's
    // internal Event objects (onX, capitalized, e.g. onIceCandidate — those
    // take .subscribe() and hand back raw values with a different shape).
    // Mixing the two is an easy, silent mistake since both exist on the same
    // object; sticking to this style throughout matches the spec-compliant
    // browser API surface werift maintains for compatibility.
    pc.onnegotiationneeded = async () => {
      try {
        neg.makingOffer = true;
        const offer = await pc.createOffer();
        if (pc.signalingState !== 'stable') return;
        await pc.setLocalDescription(offer);
        // The app reads offers as { sdp, seq } (see sendVoiceSignal there).
        this._sendSignal(peerId, 'offer', { sdp: pc.localDescription, seq: ++this._offerSignalSeq, page: this._offerPageId });
      } catch (err) {
        this.emit('error', err);
      } finally {
        neg.makingOffer = false;
      }
    };
    pc.onicecandidate = (event) => {
      if (event && event.candidate) this._sendSignal(peerId, 'ice', event.candidate);
    };
    pc.onconnectionstatechange = () => {
      if ((pc.connectionState === 'failed' || pc.connectionState === 'closed') && this.peers.get(peerId) && this.peers.get(peerId).pc === pc) {
        this.peers.delete(peerId);
      }
    };

    this.peers.set(peerId, { pc, neg, audioTx, lastOfferSeq: 0 });
    return this.peers.get(peerId);
  }

  async _sendSignal(to, type, payload) {
    try { await this.request('POST', '/voice/signal', { to, type, payload }); } catch (err) { /* transient */ }
  }

  async handleRoomSignal(sig) {
    if (sig.type === 'force-disconnect') {
      await this.leave();
      this.emit('forceDisconnected');
    } else if (sig.type === 'force-move') {
      const { channelId, channelName } = sig.payload || {};
      if (!channelId) return;
      await this.joinChannel(channelId, { bitrate: this.bitrate, serverId: this.serverId });
      this.emit('forceMoved', { channelId, channelName });
    } else if (sig.type === 'gateway-migrate') {
      // The call's home voice server changed and dropped the bot from the
      // old copy; joining again lands it in the real one. Connections to
      // people are unaffected (media never went through that server).
      try { await this._postJoin(); } catch (err) { this.emit('error', err); }
    }
  }

  async handlePeerSignal(sig) {
    const peer = this._connectToPeer(sig.from);
    if (!peer) return;
    const { pc, neg } = peer;
    try {
      if (sig.type === 'offer') {
        // Offers arrive as { sdp, seq } (the app's sendVoiceSignal), so the
        // description itself is payload.sdp. A seq older than one already
        // applied is a late duplicate from the poll fallback.
        const { sdp, seq } = (sig.payload && sig.payload.sdp) ? sig.payload : { sdp: sig.payload, seq: 0 };
        if (seq && seq < peer.lastOfferSeq) return;
        if (seq) peer.lastOfferSeq = seq;
        const collision = neg.makingOffer || pc.signalingState !== 'stable';
        neg.ignoreOffer = !neg.polite && collision;
        if (neg.ignoreOffer) return;
        await pc.setRemoteDescription(sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this._sendSignal(sig.from, 'answer', pc.localDescription);
      } else if (sig.type === 'answer') {
        // A stray second answer can genuinely arrive: both sides re-scan
        // current participants on a timer and each independently calls
        // _connectToPeer for anyone they don't have a connection to yet, so
        // two negotiations for the same pair can start within the same poll
        // window. Perfect negotiation's makingOffer/ignoreOffer collision
        // check (above) resolves who's offering, but by the time a now-
        // superfluous answer for the negotiation that lost arrives, this pc
        // is already back to 'stable' — werift throws on
        // setRemoteDescription(answer) outside have-local-offer/have-remote-
        // pranswer, so skip it instead of crashing the whole bot over a
        // signal nothing needs anymore.
        if (pc.signalingState !== 'have-local-offer' && pc.signalingState !== 'have-remote-pranswer') return;
        await pc.setRemoteDescription(sig.payload);
      } else if (sig.type === 'ice') {
        try { await pc.addIceCandidate(sig.payload); } catch (err) { if (!neg.ignoreOffer) this.emit('error', err); }
      }
      // Anything else (an 'sfu-hello' from someone joining the call) only
      // needed the connection stood up above, which offers on its own.
    } catch (err) {
      this.emit('error', err);
    }
  }
}

module.exports = VoiceClient;
