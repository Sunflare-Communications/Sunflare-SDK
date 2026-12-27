# Sunflare bot SDK

`sunflare-bot.js` is a small Node.js client for writing bots: one file, no dependencies. It needs Node 18 or newer. On
Node 22 and up, messages arrive the moment they're sent; on older Node, `npm install ws` gets you the same, or it asks for
new messages every few seconds instead.

```js
const SunflareBot = require('./sunflare-bot');

const bot = new SunflareBot(process.env.SUNFLARE_BOT_TOKEN);
bot.on('ready', () => console.log(`Logged in as ${bot.user.username}`));
bot.command('ping', msg => msg.reply('Pong!'));
bot.login();
```

Make a bot and get its token in the [Developer Portal](https://sunflare.me/developers). Commands with hints, buttons,
menus, events and everything else are in the guide: https://sunflare.me/docs/bots

| File | What it is |
|---|---|
| `sunflare-bot.js` | The library |
| `example-bot.js` | A few commands, to start from: `node example-bot.js` |
| `music-bot/` | A bigger one: joins a voice channel and plays music. It has its own README |
