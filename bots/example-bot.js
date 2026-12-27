// Run: node example-bot.js
// Set SUNFLARE_BOT_TOKEN to the token you got when creating the bot
// (User Settings -> Developer Portal -> Create Bot). Requires Node 18+;
// on Node 22+ messages arrive live over the realtime socket.

const SunflareBot = require('./sunflare-bot');

const bot = new SunflareBot(process.env.SUNFLARE_BOT_TOKEN, {
  // Point at a local server with baseUrl: 'http://localhost:3000'.
  apiUrl: process.env.SUNFLARE_API_URL || undefined,
});

bot.on('ready', ({ realtime }) => {
  console.log(`Logged in as ${bot.user.username} (${realtime ? 'live' : 'polling'})`);
});

bot.command('ping', msg => msg.reply('Pong!'), { description: 'Check the bot is alive' });

bot.command('roll', (msg, args) => {
  const sides = Math.min(Math.max(Number(args[0]) || 6, 2), 1000);
  msg.reply(`You rolled ${1 + Math.floor(Math.random() * sides)} (d${sides})`);
}, { description: 'Roll a die: !roll 20' });

bot.command('help', msg => {
  msg.reply(bot.commands.map(c => `\`${bot.prefix}${c.name}\`: ${c.description}`).join('\n'));
}, { description: 'List the commands' });

bot.on('message', msg => {
  if (msg.isMe) return;
  console.log(`${msg.dmId ? 'DM ' + msg.dmId : '#' + msg.channelId} ${msg.author}: ${msg.text}`);
  if (msg.mentionsMe) msg.react('👋').catch(() => {});
});

bot.on('error', err => {
  console.error('bot error:', err.message);
});

bot.login().catch(err => {
  console.error('Could not log in:', err.message);
  process.exit(1);
});
