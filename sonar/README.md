# Sonar SDK 0.1.1

What this computer is playing, for any project: the song, its cover, where it is, and the player's buttons, as they
change. It's the part of Sunflare that reads what you're listening to, as a library.

It hears any app that shows up in the system's own media controls (the ones your media keys work on): Spotify, a browser
tab, VLC and most other players. Windows 10 and 11, and Linux from Ubuntu 20.04 or Debian 11 on (players that speak
MPRIS, which is nearly all of them), 64-bit Intel and AMD. It reads what the players tell the system on this computer. Nothing goes over the network, and
Sunflare doesn't need to be installed.

The full guide: https://sunflare.me/docs/sonar-sdk

| Folder | What's in it |
|---|---|
| `node/` | `sonar.js`, for Node.js 16 or newer and Electron |
| `csharp/` | `Sonar.cs`, for .NET and Unity |
| `include/` | `sonar.h`, for C, C++ and any language that can call C |
| `windows-x64/` | `sonar.dll`, `sonar.lib` to link with, and `sonar-cli.exe` |
| `linux-x64/` | `libsonar.so` and `sonar-cli` |
| `examples/` | A small program in each |

## Node.js

```js
const { Sonar } = require('./node/sonar.js');

const sonar = new Sonar().start();
sonar.on('media', m => console.log(m ? `${m.title} by ${m.artist} (${m.appName})` : 'nothing plays'));
sonar.on('art', a => { /* a.picture is the cover's bytes, a.type its type; null when the song has none */ });

// whenever you need them:
// sonar.position        where the song is right now, in milliseconds
// sonar.press('next')   or playpause, previous, shuffle, repeat; a promise of whether the player took it
// sonar.stop()          your program stays open until then
```

Ship `sonar-cli` for your system beside `sonar.js`, or give its place: `new Sonar({ path })`.

## C#

```csharp
using Sunflare.Sonar;

var sonar = new SonarClient();
sonar.MediaChanged += m => Console.WriteLine(m == null ? "nothing plays" : m.Title + " by " + m.Artist);
sonar.Start();
```

Add `Sonar.cs` to your project and put `sonar.dll` (Windows) or `libsonar.so` (Linux) beside your program, or in
`Assets/Plugins` in Unity.

## C and C++

```c
sonar *s = sonar_open(NULL);
const sonar_event *e;
while ((e = sonar_next(s, -1)) && e->kind != SONAR_END)
    if (e->kind == SONAR_MEDIA) printf("%s by %s\n", e->title, e->artist);
sonar_free(s);
```

In a game, call `sonar_next(s, 0)` once a frame until it returns `NULL`: it doesn't wait, and you need no thread.

## Any other language

Start `sonar-cli` and read a line of JSON for each change:

```
{"event":"media","playing":true,"title":"...","artist":"...","album":"...","app":"Spotify.exe","appName":"Spotify","position":12345,"duration":200000,"rate":1.0,"shuffle":false,"repeat":"none","can":{"playpause":true,"next":true,"previous":true,"shuffle":true,"repeat":true}}
{"event":"place","position":17350}
{"event":"art","title":"...","artist":"...","type":"image/jpeg","data":"<base64>"}
{"event":"nothing"}
{"event":"end"}
```

Times are in milliseconds. `place` comes every 5 seconds or so while nothing else changes; between lines, add the time that
passed times `rate` while `playing`. `art` comes only with `--art`; its `type` and `data` are `null` for a song without a
cover. `end` is the last line.

Write lines to its input to press a button (`press next`, answered with `{"event":"pressed","button":"next","taken":true}`)
or pass over players (`skip Spotify.exe`, with tabs between more than one). It ends when its input is closed.
`sonar-cli --once` writes one line about what plays now and ends; `sonar-cli --help` lists the rest.

## Good to know

- Players fill in the cover a moment after the song: keep the old one off the screen until `art` comes. The song's length
  can come a moment later too, as another `media` event.
- `sonar.skip([...])` passes over players by their `app`. When something else plays, that's shown instead.
- One player is shown at a time: the first that plays, or else the first that's paused.
- A button the player doesn't have right now is off in `can` (Node.js), `Can()` (C#) and `buttons` (C).
- On Linux a player can give a web link in place of a cover (Spotify does). Sonar doesn't go online, so those songs come
  without one.
- Some players don't say their album, or how long a live stream is (`duration` is 0).

Free to use in your own projects, free or paid: see `LICENSE.txt`.
