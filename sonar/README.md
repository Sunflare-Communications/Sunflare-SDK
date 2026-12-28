# Sonar SDK 0.2.0

What this computer is playing, for any project: the song, its cover, where it is, and the player's buttons, as they
change. It's the part of Sunflare that reads what you're listening to, as a library that stands on its own: Sunflare
doesn't need to be installed, there's no account or key, and nothing goes over the network.

It hears any app that shows up in the system's own media controls (the ones your media keys work on): Spotify, a browser
tab, VLC and most other players. Windows 10 and 11, and Linux from Ubuntu 20.04 or Debian 11 on (players that speak
MPRIS, which is nearly all of them), 64-bit Intel and AMD.

## Add it to your project

Everything it needs is inside, for both systems. The files are on the
[releases page](https://github.com/Sunflare-Communications/Sunflare-SDK/releases/tag/sonar-0.2.0).

| Your project | Do this |
|---|---|
| Node.js, Electron | `npm install https://github.com/Sunflare-Communications/Sunflare-SDK/releases/download/sonar-0.2.0/sunflare-sonar-0.2.0.tgz` |
| .NET | Download `Sunflare.Sonar.0.2.0.nupkg` into a folder, then `dotnet add package Sunflare.Sonar --source <that folder>` |
| C, C++ | Unpack `sonar-sdk-0.2.0.zip` and link with `sonar-static.lib` or `libsonar.a`, or use its `CMakeLists.txt` |
| Rust | `cargo add sonar-sdk --git https://github.com/Sunflare-Communications/Sunflare-SDK --tag sonar-0.2.0` |
| Unity | From the zip: `Sonar.cs` into your scripts, `sonar.dll` and `libsonar.so` into `Assets/Plugins` |
| Anything else | From the zip: `sonar-cli`, one program that writes a line of JSON for each change |

## Node.js

```js
const { Sonar } = require('sunflare-sonar');

const sonar = new Sonar().start();
sonar.on('media', m => console.log(m ? `${m.title} by ${m.artist} (${m.appName})` : 'nothing plays'));
sonar.on('art', a => { /* a.picture is the cover's bytes, a.type its type; null when the song has none */ });

// whenever you need them:
// sonar.position        where the song is right now, in milliseconds
// sonar.press('next')   or playpause, previous, shuffle, repeat; a promise of whether the player took it
// sonar.stop()          your program stays open until then
```

Node.js 16 or newer, with types for TypeScript. In an Electron app packed with asar, keep the package outside it
(`asarUnpack`, `node_modules/sunflare-sonar/**`), since programs can't run from inside. Without npm: `sonar.js` from the
zip, with `sonar-cli` for your system beside it or at `new Sonar({ path })`.

## C#

```csharp
using Sunflare.Sonar;

var sonar = new SonarClient();
sonar.MediaChanged += m => Console.WriteLine(m == null ? "nothing plays" : m.Title + " by " + m.Artist);
sonar.Start();
```

The package puts the library beside your program by itself. To have it all in one file, publish with
`-p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true`.

For a project that others build too, unpack the zip into it and point a `<ProjectReference>` at
`csharp/Sunflare.Sonar.csproj`: it does the same without a package folder on each computer. In .NET Framework, add `Sonar.cs`
to your project and put `sonar.dll` beside your program.

## C and C++

```c
sonar *s = sonar_open(NULL);
const sonar_event *e;
while ((e = sonar_next(s, -1)) && e->kind != SONAR_END)
    if (e->kind == SONAR_MEDIA) printf("%s by %s\n", e->title, e->artist);
sonar_free(s);
```

In a game, call `sonar_next(s, 0)` once a frame until it returns `NULL`: it doesn't wait, and you need no thread.

With the static library Sonar is part of your program, with nothing to ship beside it:

```
cl /utf-8 /Iinclude your.c windows-x64\sonar-static.lib
gcc -Iinclude your.c linux-x64/libsonar.a -lpthread -ldl -lm -o your-program
```

With CMake:

```cmake
add_subdirectory(sonar-sdk-0.2.0)
target_link_libraries(your_program sonar)
```

`sonar-static.lib` is for Visual C++, with either C runtime (`/MT`, `/MD`). For other compilers, and for languages that
load libraries, there's `sonar.dll` (`sonar.lib` to link with it) and `libsonar.so`.

## Rust

```rust
let sonar = sonar::Sonar::open(&[]).expect("Windows or Linux");
while let Some(event) = sonar.next(None) {
    match event {
        sonar::Event::Media(m) => println!("{} by {}", m.title, m.artist),
        sonar::Event::End => break,
        _ => {}
    }
}
```

Rust 1.89 or newer. The package is `sonar-sdk`, and the crate you use is `sonar`.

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
- `sonar.skip([...])` passes over players by their `app`. When something else plays, that's shown instead. If your own
  program plays sound, it can show up as a player too: pass over it the same way.
- One player is shown at a time: the first that plays, or else the first that's paused.
- A button the player doesn't have right now is off in `can` (Node.js), `Can()` (C#) and `buttons` (C).
- On Linux a player can give a web link in place of a cover (Spotify does). Sonar doesn't go online, so those songs come
  without one.
- Some players don't say their album, or how long a live stream is (`duration` is 0).
- The files aren't code signed: ship them as part of your own program.

## In the zip

| Folder | What's in it |
|---|---|
| `node/` | `sonar.js` and its types |
| `csharp/` | `Sonar.cs`, and `Sunflare.Sonar.csproj` to point a `<ProjectReference>` at |
| `include/` | `sonar.h`, for C, C++ and any language that can call C. It explains every call |
| `windows-x64/` | `sonar-static.lib`, `sonar.dll` with `sonar.lib`, and `sonar-cli.exe` |
| `linux-x64/` | `libsonar.a`, `libsonar.so` and `sonar-cli` |
| `examples/` | A small program in Node.js, C# and C |

The full guide: https://sunflare.me/docs/sonar-sdk

Free to use in your own projects, free or paid: see `LICENSE.txt`. Ship `THIRD-PARTY-NOTICES.txt` with it.
