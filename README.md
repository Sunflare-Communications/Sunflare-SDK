# Sunflare SDK

For building on [Sunflare](https://sunflare.me). Four SDKs, each in a folder of its own, with its own version:

| Folder | What it's for | Languages | Guide |
|---|---|---|---|
| [`bots/`](bots) | Bots that read and answer messages, with slash commands, buttons and menus | Node.js | [Writing bots](https://sunflare.me/docs/bots) |
| [`plugins/`](plugins) | Plugins that add buttons, menu items and panels to the Sunflare app itself | Lua, C# | [Writing plugins](https://sunflare.me/docs/plugins) |
| [`rich-presence/`](rich-presence) | Your game tells Sunflare what's going on in it: the match, the party, the time, and a Join button for friends | Node.js, C# | [Rich Presence SDK](https://sunflare.me/docs/rich-presence-sdk) |
| [`sonar/`](sonar) | What a computer is playing: the song, its cover, its place and its buttons | Node.js, C#, C, C++, Rust, or any language that can start a program | [Sonar SDK](https://sunflare.me/docs/sonar-sdk) |

You only need the folder you want. The bot library and Rich Presence are one file each. Sonar comes as
packages with everything inside, already built for Windows and Linux, on the
[releases page](https://github.com/Sunflare-Communications/Sunflare-SDK/releases); it works without Sunflare. The download
for plugins has the C# compiler; a plugin in Lua needs nothing but its own file.

All four are free to use in your own projects, free or paid. The terms are in each folder's `LICENSE.txt`.

## Working on them

```
node plugins/package.js          the plugin SDK's download, in plugins/target (needs HeliosSharp and the .NET SDK)
node --test                      Rich Presence, and the plugins and Sonar's packages once they're packaged; the C# halves
                                 need the .NET SDK
cd sonar
cargo test --workspace           Sonar, on Windows and on Linux
```

The bot library is tested against the server itself, in Sunflare's own tests.

Sonar's download is built in two steps: `sonar/build-linux.sh <folder>` on Ubuntu, then
`node sonar/package.js --linux <folder>` on Windows. The zip and the packages are in `sonar/target/sonar-dist`.
