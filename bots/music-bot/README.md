# Sunflare Music Bot

Joins a voice channel and plays audio from YouTube. `!play <song name or URL>` in any
text channel joins whichever voice channel you're currently in and streams the audio
there. It can play in several servers at once.

## Requirements

- Node 18+ (22+ recommended: commands are answered live over the realtime socket)
- [ffmpeg](https://ffmpeg.org/) and [yt-dlp](https://github.com/yt-dlp/yt-dlp) on `PATH`
  (or set `FFMPEG_PATH`/`YTDLP_PATH` to their full exe paths)
- A bot token from **User Settings → Developer Portal** (create a bot, then use its
  Invite Link to add it to your server). The bot needs permission to connect to the
  voice channel and to send messages in the text channel.

> Downloading audio from YouTube outside YouTube's own player isn't something YouTube's
> Terms of Service allow. That's a call for whoever runs this bot to make about their
> own server; it's not enforced or worked around here.

## Setup

```
cd bots/music-bot
npm install
set SUNFLARE_BOT_TOKEN=<id>.<secret>     (PowerShell: $env:SUNFLARE_BOT_TOKEN="...")
npm start
```

It talks to `https://api.sflr.cloud/v2` by default. For a local server, set
`SUNFLARE_BASE_URL=http://localhost:3000`. `BOT_PREFIX` changes the `!`.

## Commands

- `!play <query or URL>` (`!p`): join your voice channel and play, or add to the queue
- `!skip` (`!s`): skip the current song
- `!stop` (`!leave`): clear the queue and leave voice
- `!queue` (`!q`): show what's playing and what's queued
- `!np`: the current song, how far in it is, and who asked for it
- `!remove <n>`: take song number n out of the queue
- `!clear`: empty the queue (the current song keeps playing)
- `!help`: list the commands

It leaves on its own a minute after everyone else leaves the channel, or five
minutes after the queue runs out.

## How it works

`sunflare-bot.js` (one folder up) handles text: commands arrive over the realtime
socket. Playing audio means being a real WebRTC peer, so `voice-client.js` does what a
browser tab does: joins the call over the REST API, then opens one
[werift](https://github.com/shinyoshiaki/werift-webrtc) peer connection per person in
the call and runs the same perfect-negotiation handshake. The app routes group calls
through an SFU, but still answers a direct connection from anyone who offers one, and
that's how the bot reaches everyone.

Voice signals are queued per account, not per call, so one shared poller reads them
and hands each to the call it belongs to; that's what lets one bot play in several
servers at once.

`youtube.js` downloads the audio with `yt-dlp` and hands it to `ffmpeg`, which encodes
it to Opus and muxes it straight into RTP packets aimed at a local UDP port. That's the
part that would otherwise be the hard part (Opus encoding and RTP packetization and
timing). The bot just relays each packet ffmpeg produces into every peer connection,
so everyone in the channel gets the same audio.
