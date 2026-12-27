'use strict';
// The Rich Presence SDK for Node (node/sunflare-rich-presence.js), against a stand-in for Sunflare Oxide's pipe
// that answers the way its game_ipc.rs does: the greeting, the activity, Join, a ping, and a refused id.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const sdk = require('../node/sunflare-rich-presence.js');
const { encode, toWire } = sdk;
// every client made here, stopped when its test ends
const clients = new Set();
class RichPresence extends sdk.RichPresence {
  constructor(o) { super(o); clients.add(this); }
}
test.afterEach(async () => {
  for (const c of clients) c.stop();
  clients.clear();
  for (const s of [...open]) await s.close();
});

const APP = 'a1b2c3d4e5f60718293a4b5c';
let n = 0;
const pipePath = () => (process.platform === 'win32' ? `\\\\?\\pipe\\sunflare-ipc-test-${process.pid}-${++n}` : path.join(os.tmpdir(), `sf-rp-test-${process.pid}-${++n}.sock`));
const until = async (what, ms = 3000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

// One listener; heard is every message from the game, in order.
const open = new Set();
function standIn(at) {
  const heard = [], games = new Set();
  const server = net.createServer(socket => {
    games.add(socket);
    let buf = Buffer.alloc(0), app = '';
    socket.on('error', () => {});
    socket.on('close', () => games.delete(socket));
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8 && buf.length >= 8 + buf.readUInt32LE(4)) {
        const op = buf.readUInt32LE(0), len = buf.readUInt32LE(4);
        const msg = JSON.parse(buf.subarray(8, 8 + len).toString('utf8'));
        buf = buf.subarray(8 + len);
        heard.push({ op, msg });
        if (op === 0) {
          app = String(msg.client_id);
          if (!/^(\d{5,24}|[0-9a-f]{24})$/.test(app)) { socket.end(encode(2, { code: 4000, message: 'Invalid Client ID' })); return; }
          socket.write(encode(1, { cmd: 'DISPATCH', evt: 'READY', nonce: null, data: { v: 1, user: { id: '1', username: 'sunflare' } } }));
        } else if (op === 1 && msg.cmd === 'SET_ACTIVITY') {
          socket.write(encode(1, { cmd: msg.cmd, data: msg.args.activity, evt: null, nonce: msg.nonce }));
        } else if (op === 1 && (msg.cmd === 'SUBSCRIBE' || msg.cmd === 'UNSUBSCRIBE')) {
          socket.write(encode(1, { cmd: msg.cmd, data: { evt: msg.evt }, evt: null, nonce: msg.nonce }));
        } else if (op === 1) {
          socket.write(encode(1, { cmd: msg.cmd, data: { code: 4002, message: 'Not available here' }, evt: 'ERROR', nonce: msg.nonce }));
        }
      }
    });
  });
  const it = {
    heard,
    say: (op, v) => { for (const g of games) g.write(encode(op, v)); },
    close: () => new Promise(r => { open.delete(it); for (const g of games) g.destroy(); server.close(() => r()); }),
  };
  open.add(it);
  return new Promise(resolve => server.listen(at, () => resolve(it)));
}

test('what an activity is sent as', () => {
  assert.deepStrictEqual(toWire({ details: '  Ranked, on Mirage ', state: 'In a party', partySize: 2, partyMax: 5, startTimestamp: new Date(1700000000000), joinSecret: 'lobby-7' }),
    { details: 'Ranked, on Mirage', state: 'In a party', timestamps: { start: 1700000000000 }, party: { size: [2, 5] }, secrets: { join: 'lobby-7' } });
  assert.strictEqual(toWire({ details: 'x'.repeat(300) }).details.length, 128);
  // a party needs both numbers, the most at least as many as are in it
  assert.deepStrictEqual(toWire({ partySize: 6, partyMax: 5, state: '', endTimestamp: -1 }), {});
  assert.deepStrictEqual(toWire({ partySize: 2 }), {});
  // pictures are https links alone
  assert.deepStrictEqual(toWire({ image: 'https://example.com/map.png', badge: 'https://example.com/rank.png' }), { assets: { large_image: 'https://example.com/map.png', small_image: 'https://example.com/rank.png' } });
  assert.deepStrictEqual(toWire({ image: 'http://example.com/a.png', badge: 'https://example.com/' + 'x'.repeat(300) }), {});
  assert.strictEqual(toWire(null), null);
  // the frame: its kind and length, little-endian, then the JSON
  assert.deepStrictEqual([...encode(1, { a: 1 })], [1, 0, 0, 0, 7, 0, 0, 0, ...Buffer.from('{"a":1}')]);
});

test('a client id is checked before anything is sent', () => {
  for (const bad of ['', 'abc', 'A1B2C3D4E5F60718293A4B5C', 'a1b2c3d4e5f60718293a4b5', undefined]) assert.throws(() => new RichPresence({ clientId: bad }), /Developer Portal/);
  assert.doesNotThrow(() => new RichPresence({ clientId: '367827983903490050' }));
});

test('kept while Sunflare is away, sent when it comes, Join heard, and again after it restarts', { timeout: 20000 }, async () => {
  const at = pipePath();
  const rp = new RichPresence({ clientId: APP, path: at, retryMs: 100 }).start();
  const joins = [];
  let readies = 0, gone = 0;
  rp.on('ready', () => readies++);
  rp.on('disconnected', () => gone++);
  rp.on('join', s => joins.push(s));
  // nothing listening yet: kept for later
  assert.strictEqual(await rp.setActivity({ details: 'In the lobby', partySize: 1, partyMax: 4, joinSecret: 'L1' }), false);
  let s = await standIn(at);
  await until(() => s.heard.some(h => h.msg.cmd === 'SET_ACTIVITY'));
  assert.deepStrictEqual(s.heard[0], { op: 0, msg: { v: 1, client_id: APP, sdk: `node/${sdk.VERSION}` } });
  assert.ok(s.heard.some(h => h.msg.cmd === 'SUBSCRIBE' && h.msg.evt === 'ACTIVITY_JOIN'), 'asks for Join, having a listener');
  const set = s.heard.find(h => h.msg.cmd === 'SET_ACTIVITY').msg;
  assert.deepStrictEqual(set.args, { pid: process.pid, activity: { details: 'In the lobby', party: { size: [1, 4] }, secrets: { join: 'L1' } } });
  assert.strictEqual(rp.connected, true);
  // answered now
  assert.strictEqual(await rp.setActivity({ details: 'Round 2' }), true);
  s.say(1, { cmd: 'DISPATCH', evt: 'ACTIVITY_JOIN', data: { secret: 'L1' }, nonce: null });
  s.say(3, { n: 7 });
  await until(() => joins.length === 1 && s.heard.some(h => h.op === 4));
  assert.deepStrictEqual(s.heard.find(h => h.op === 4).msg, { n: 7 });
  assert.deepStrictEqual(joins, ['L1']);
  // Sunflare closes, then starts again: the latest activity goes again
  await s.close();
  await until(() => gone === 1 && !rp.connected);
  s = await standIn(at);
  await until(() => s.heard.some(h => h.msg.cmd === 'SET_ACTIVITY'));
  assert.strictEqual(readies, 2);
  assert.deepStrictEqual(s.heard.find(h => h.msg.cmd === 'SET_ACTIVITY').msg.args.activity, { details: 'Round 2' });
  assert.strictEqual(await rp.clearActivity(), true);
  assert.strictEqual(s.heard.filter(h => h.msg.cmd === 'SET_ACTIVITY').pop().msg.args.activity, null);
  rp.stop();
  await until(() => s.heard.some(h => h.op === 2));
  await s.close();
});

test('no Join asked for without a listener, and a refused id stops it', { timeout: 20000 }, async () => {
  const at = pipePath();
  const s = await standIn(at);
  const rp = new RichPresence({ clientId: '367827983903490050', path: at, retryMs: 100 }).start();
  await until(() => rp.connected);
  await rp.setActivity({ state: 'Solo' });
  assert.ok(!s.heard.some(h => h.msg.cmd === 'SUBSCRIBE'));
  rp.on('join', () => {});
  await until(() => s.heard.some(h => h.msg.cmd === 'SUBSCRIBE'));
  rp.stop();
  await s.close();

  // the stand-in refuses what Sunflare would: the SDK gives up rather than knocking every few seconds
  const at2 = pipePath();
  const s2 = await standIn(at2);
  const bad = new RichPresence({ clientId: APP, path: at2, retryMs: 100 });
  bad.clientId = 'not-an-id';
  const errors = [];
  bad.on('error', e => errors.push(e.message));
  bad.start();
  await until(() => errors.length === 1);
  assert.match(errors[0], /refused the client id/);
  await new Promise(r => setTimeout(r, 350));
  assert.strictEqual(s2.heard.filter(h => h.op === 0).length, 1, 'tried once');
  bad.stop();
  await s2.close();
});

// The C# SDK (csharp/SunflareRichPresence.cs), built as .NET Standard 2.0 with C# 7.3 (what Unity takes) and run
// from a small program against the same stand-in. Needs the .NET SDK; skipped without it.
const { execFileSync, spawn } = require('child_process');
const dotnet = (() => { try { execFileSync('dotnet', ['--version'], { stdio: 'ignore' }); return true; } catch (err) { return false; } })();
test('the C# SDK: kept, sent, Join, a ping, back after a restart, cleared', { skip: !dotnet && 'no .NET SDK', timeout: 240000 }, async () => {
  const cs = path.join(__dirname, '..', 'csharp', 'SunflareRichPresence.cs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-rp-cs-'));
  try {
    const proj = (tf, extra) => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${tf}</TargetFramework><LangVersion>7.3</LangVersion><TreatWarningsAsErrors>true</TreatWarningsAsErrors>${extra}</PropertyGroup><ItemGroup><Compile Include="${cs}" /></ItemGroup></Project>`;
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'lib.csproj'), proj('netstandard2.0', ''));
    execFileSync('dotnet', ['build', '-nologo', '-v', 'q', path.join(dir, 'lib')], { stdio: 'pipe', timeout: 180000 });
    fs.mkdirSync(path.join(dir, 'app'));
    fs.writeFileSync(path.join(dir, 'app', 'app.csproj'), proj('net8.0', '<OutputType>Exe</OutputType>').replace('<LangVersion>7.3</LangVersion>', ''));
    fs.writeFileSync(path.join(dir, 'app', 'Program.cs'), `using System;
using Sunflare.RichPresence;
static class P {
  static int Main(string[] a) {
    Console.OutputEncoding = System.Text.Encoding.UTF8;
    var rp = new RichPresenceClient("${APP}", TimeSpan.FromMilliseconds(200), a[0]);
    rp.Ready += () => Console.WriteLine("ready");
    rp.Disconnected += () => Console.WriteLine("disconnected");
    rp.Join += s => { Console.WriteLine("join " + s); rp.SetActivity(new Activity { Details = "Joined " + s, PartySize = 2, PartyMax = 4 }); };
    rp.Start();
    Console.WriteLine("kept " + rp.SetActivity(new Activity { Details = "In the lobby", State = "  Waiting  ", PartySize = 1, PartyMax = 4, Start = DateTimeOffset.FromUnixTimeMilliseconds(1700000000000), Image = "https://example.com/map.png", Badge = "http://example.com/no.png", JoinSecret = "L1" }));
    try { new RichPresenceClient("NOT-AN-ID"); } catch (ArgumentException) { Console.WriteLine("bad id refused"); }
    Console.ReadLine();
    Console.WriteLine("cleared " + rp.ClearActivity());
    rp.Dispose();
    Console.WriteLine("stopped");
    return 0;
  }
}
`);
    execFileSync('dotnet', ['build', '-nologo', '-v', 'q', '-o', path.join(dir, 'out'), path.join(dir, 'app')], { stdio: 'pipe', timeout: 180000 });
    const at = pipePath();
    // a pipe goes by its name on Windows; elsewhere .NET takes a rooted name as the socket's path
    const name = process.platform === 'win32' ? at.replace(/^\\\\\?\\pipe\\/, '') : at;
    const out = [];
    const child = spawn(path.join(dir, 'out', process.platform === 'win32' ? 'app.exe' : 'app'), [name], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.on('data', d => out.push(...d.toString().split(/\r?\n/).filter(Boolean)));
    try {
      await until(() => out.includes('kept False') && out.includes('bad id refused'), 20000);
      let s = await standIn(at);
      const sets = () => s.heard.filter(h => h.msg.cmd === 'SET_ACTIVITY');
      await until(() => sets().length && s.heard.some(h => h.msg.cmd === 'SUBSCRIBE'), 8000);
      assert.deepStrictEqual(s.heard[0].msg, { v: 1, client_id: APP, sdk: `csharp/${/const string Version = "([^"]+)"/.exec(fs.readFileSync(cs, 'utf8'))[1]}` });
      assert.deepStrictEqual(sets()[0].msg.args, { pid: child.pid, activity: { details: 'In the lobby', state: 'Waiting', timestamps: { start: 1700000000000 }, party: { size: [1, 4] }, assets: { large_image: 'https://example.com/map.png' }, secrets: { join: 'L1' } } });
      s.say(1, { cmd: 'DISPATCH', evt: 'ACTIVITY_JOIN', data: { secret: 'L1 "x" \u00e9' }, nonce: null });
      s.say(3, { n: 5 });
      await until(() => sets().length === 2 && s.heard.some(h => h.op === 4), 8000);
      assert.ok(out.includes('join L1 "x" \u00e9'));
      assert.deepStrictEqual(sets()[1].msg.args.activity, { details: 'Joined L1 "x" \u00e9', party: { size: [2, 4] } });
      assert.deepStrictEqual(s.heard.find(h => h.op === 4).msg, { n: 5 });
      await s.close();
      await until(() => out.includes('disconnected'), 8000);
      s = await standIn(at);
      await until(() => sets().length, 8000);
      assert.strictEqual(sets()[0].msg.args.activity.details, 'Joined L1 "x" \u00e9');
      child.stdin.write('\n');
      await until(() => out.includes('stopped'), 8000);
      assert.strictEqual(sets().pop().msg.args.activity, null);
      assert.ok(out.includes('cleared True') && s.heard.some(h => h.op === 2));
      assert.strictEqual(out.filter(l => l === 'ready').length, 2);
    } finally {
      child.kill();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
