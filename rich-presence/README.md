# Sunflare Rich Presence SDK

Your game tells Sunflare what's going on in it: a line or two about the match, how full the party is, how long it's been
or how long is left, a picture, and a **Join** button for the player's friends. It talks to the Sunflare app on the same
computer, and nothing goes over the network from your game.

| File | For |
|---|---|
| `node/sunflare-rich-presence.js` | Node.js 16 or newer, and Electron |
| `csharp/SunflareRichPresence.cs` | .NET Standard 2.0 and C# 7.3 or newer |

Each is one file with no dependencies: copy it into your project.

```js
const { RichPresence } = require('./sunflare-rich-presence.js');

const presence = new RichPresence({ clientId: 'your application id' }).start();
presence.setActivity({ details: 'Ranked, on Mirage', state: 'In a party', partySize: 2, partyMax: 5, startTimestamp: Date.now() });
presence.on('join', secret => { /* a friend pressed Join: take this player to them */ });
```

```csharp
using Sunflare.RichPresence;

var presence = new RichPresenceClient("your application id");
presence.Join += secret => { /* a friend pressed Join: take this player to them */ };
presence.Start();
presence.SetActivity(new Activity { Details = "Ranked, on Mirage", State = "In a party", PartySize = 2, PartyMax = 5 });
```

The application id comes from the [Developer Portal](https://sunflare.me/developers).

**Not in Sunflare yet:** it comes in a later version of the Windows app, so you can build it into your game now. Until a
player has that version, the SDK keeps looking for it in the background and your game runs as it always did. Players will
need Game Details turned on in Settings > Game Activity.

The full guide, with the limits and the protocol for other languages: https://sunflare.me/docs/rich-presence-sdk

Free to use in your own projects, free or paid: see `LICENSE.txt`.
