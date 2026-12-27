// Resolves a search query or URL to audio via yt-dlp, transcodes it to Opus
// with ffmpeg, and relays the result into a VoiceClient.
//
// The trick that makes this simple instead of a manual audio-encoding/RTP-
// packetization project: ffmpeg's own RTP muxer (`-f rtp rtp://host:port`)
// already produces correctly-packetized, correctly-paced Opus RTP packets —
// we just listen on that UDP port and hand each packet to werift's
// track.writeRtp() almost as-is (see voice-client.js).
//
// yt-dlp downloads to a real temp file rather than piping straight into
// ffmpeg's stdin. A pipe looked simpler and is what most quick examples show,
// but ffmpeg can't seek backward on one to re-probe the container/codec if
// its first guess is wrong, which is a well-known source of "Invalid data
// found when processing input" — a plain file lets ffmpeg read it properly.
// The tradeoff is playback starts after the download finishes rather than
// while it's still coming in.
//
// yt-dlp downloading audio from YouTube outside YouTube's own player sits in
// a legal gray area under YouTube's Terms of Service — flagged to whoever's
// running this bot; that's a call for them to make about their own server,
// not something this code can decide.

const { spawn } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { RtpPacket } = require('werift');

const YTDLP_PATH = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';

function getFreeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.bind(0, '127.0.0.1', () => {
      const port = sock.address().port;
      sock.close(() => resolve(port));
    });
    sock.on('error', reject);
  });
}

function isUrl(str) {
  return /^https?:\/\//i.test(str.trim());
}

function runToCompletion(cmd, args, { collectStdout } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    let out = '';
    let errTail = '';
    if (collectStdout) proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { errTail = (errTail + d).slice(-2000); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(errTail.split('\n').filter(Boolean).pop() || `${cmd} exited with code ${code}`));
      resolve(out);
    });
  });
}

// Returns { title, url, duration, startedAt, donePromise, stop() } — stop()
// tears down playback early (used for !skip / !stop). donePromise resolves
// once ffmpeg finishes streaming the file, or rejects on a real playback
// error. duration is in seconds (null for a live stream or when unknown).
async function play(voiceClient, query) {
  const input = isUrl(query) ? query.trim() : `ytsearch1:${query.trim()}`;

  // One yt-dlp run both names the video and downloads it (--print alone
  // would skip the download; --no-simulate keeps it). Two separate runs
  // used to add a whole extra yt-dlp startup and lookup before every song.
  const tempFile = path.join(os.tmpdir(), `sunflare-musicbot-${crypto.randomBytes(6).toString('hex')}.audio`);
  const printed = await runToCompletion(YTDLP_PATH, [
    '--no-playlist', '-f', 'bestaudio/best', '--no-part', '--ffmpeg-location', FFMPEG_PATH,
    // YouTube's normal "web" player client frequently 403s yt-dlp outright;
    // its android client emulation is the standard, widely-used workaround.
    '--extractor-args', 'youtube:player_client=android',
    '--no-simulate', '--print', '%(title)s\t%(duration)s\t%(webpage_url)s',
    '-o', tempFile, '--quiet', '--no-warnings', input
  ], { collectStdout: true });
  const [title, durationRaw, url] = printed.trim().split('\n')[0].split('\t');
  const cleanup = () => fs.promises.unlink(tempFile).catch(() => {});
  if (!title || !fs.existsSync(tempFile)) {
    cleanup();
    throw new Error('yt-dlp could not find that');
  }
  const duration = Number(durationRaw) > 0 ? Math.round(Number(durationRaw)) : null;

  const port = await getFreeUdpPort();
  const socket = dgram.createSocket('udp4');
  socket.bind(port, '127.0.0.1');
  socket.on('message', data => {
    try { voiceClient.broadcastRtp(RtpPacket.deSerialize(data)); } catch (err) { /* malformed/partial packet — drop it */ }
  });

  // Encodes at the voice channel's own configured bitrate (set in Channel
  // Settings, up to 256kbps) rather than a fixed rate — matches what a human
  // in the same channel actually gets. '-application audio' (not 'voip')
  // since libopus's voip profile optimizes for speech at the expense of
  // music quality; audio/music tuning is what actually uses the extra
  // bitrate for something audible.
  const bitrateKbps = Math.max(1, Math.round((voiceClient.bitrate || 64000) / 1000));
  const ffmpeg = spawn(FFMPEG_PATH, [
    '-re', '-i', tempFile,
    '-vn', '-acodec', 'libopus', '-b:a', `${bitrateKbps}k`, '-ar', '48000', '-ac', '2', '-application', 'audio',
    '-f', 'rtp', `rtp://127.0.0.1:${port}`
  ]);
  let stderrTail = '';
  ffmpeg.stderr.on('data', d => { stderrTail = (stderrTail + d).slice(-2000); });

  let stopped = false;
  const donePromise = new Promise((resolve, reject) => {
    ffmpeg.on('close', code => {
      socket.close();
      cleanup();
      if (stopped || code === 0) resolve();
      else reject(new Error('ffmpeg exited with an error: ' + stderrTail.split('\n').filter(Boolean).pop()));
    });
  });

  return {
    title,
    url: url && url !== 'NA' ? url : (isUrl(query) ? query.trim() : null),
    duration,
    startedAt: Date.now(),
    donePromise,
    stop() {
      stopped = true;
      if (!ffmpeg.killed) ffmpeg.kill('SIGKILL');
    }
  };
}

module.exports = { play };
