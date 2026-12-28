'use strict';
// The plugin SDK as it's downloaded (target/, from node plugins/package.js): its compiler, every example and the README's
// own plugins, each run by the program that runs plugins for Sunflare, against a stand-in for the app that keeps the app's
// rules on permissions and clicks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const HERE = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(HERE, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const version = /^# .* (\d+\.\d+\.\d+)$/m.exec(README)[1];
const SDK = path.join(HERE, 'target', `plugin-sdk-${version}`);
// SUNFLARE_PLUGIN_HOST: another one to run them on, such as the one the app downloads
const HOST = process.env.SUNFLARE_PLUGIN_HOST ? [process.env.SUNFLARE_PLUGIN_HOST] : ['dotnet', path.join(HERE, 'target', 'helios-host', 'helios-host.dll')];
const skip = fs.existsSync(SDK) ? false : 'node plugins/package.js first (it needs HeliosSharp)';
const windows = process.platform === 'win32';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-plugin-sdk-'));
const running = new Set();
test.afterEach(() => { for (const p of running) p.stop(); });
test.after(() => fs.rmSync(work, { recursive: true, force: true }));

const heliosc = (args, env) => spawnSync('dotnet', [path.join(SDK, 'compiler', 'heliosc.dll'), ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, ...env } });
let made = 0;
// C# source -> the .hasm file heliosc wrote for it
function compile(code) {
  const name = `p${++made}`;
  fs.writeFileSync(path.join(work, `${name}.cs`), code);
  const said = heliosc(['--plugin', `${name}.cs`]);
  assert.strictEqual(said.status, 0, said.stderr);
  return path.join(work, `${name}.hasm`);
}

// The header an app reads. Only two permissions exist.
function manifest(file) {
  const out = { permission: [] };
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 20)) {
    const m = /^(?:--|;)\s*@(\w+)\s+(.*)$/.exec(line);
    if (m && m[1] === 'permission') out.permission.push(...m[2].split(/[\s,]+/));
    else if (m) out[m[1]] = m[2];
  }
  for (const field of ['id', 'name', 'version', 'author', 'description']) assert.ok(out[field], `${file}: @${field}`);
  for (const p of out.permission) assert.ok(['messages', 'composer'].includes(p), `${file}: no permission is called ${p}`);
  return out;
}

const APP_ERROR = 'Only allowed right after the user clicks this plugin';
class App {
  constructor(file, allowed = []) {
    Object.assign(this, { heard: [], box: '', store: {}, settings: {}, panel: null, clicked: false, allowed });
    this.manifest = manifest(file);
    this.child = spawn(HOST[0], HOST.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    this.log = '';
    this.child.stderr.on('data', d => { this.log += d; });
    readline.createInterface({ input: this.child.stdout }).on('line', line => this.hear(JSON.parse(line)));
    this.code = fs.readFileSync(file, 'utf8');
    this.language = file.endsWith('.hasm') ? 'hasm' : 'lua';
    running.add(this);
  }
  send(m) { this.child.stdin.write(JSON.stringify({ source: 'sunflare-host', ...m }) + '\n'); }
  stop() { running.delete(this); this.child.stdin.end(); this.child.kill(); }
  hear(m) {
    this.heard.push(m);
    if (m.type === 'ready') this.send({ type: 'load-plugin', code: this.code, language: this.language });
    if (m.type !== 'request') return;
    const answer = {};
    try { answer.value = this.answer(m.op, m.args || {}) ?? null; answer.ok = true; } catch (e) { answer.ok = false; answer.error = e.message; }
    this.send({ type: 'response', reqId: m.reqId, ...answer });
  }
  answer(op, a) {
    const needsClick = () => { if (!this.clicked) throw new Error(APP_ERROR); };
    switch (op) {
      case 'storage.get': return this.store[a.key];
      case 'storage.set': if (a.value == null) delete this.store[a.key]; else this.store[a.key] = a.value; return true;
      case 'storage.remove': delete this.store[a.key]; return true;
      case 'settings.define': for (const f of a.fields) this.settings[f.key] = f.default; return this.settings;
      case 'settings.get': return this.settings;
      case 'composer.insert': needsClick(); this.box += a.text; return true;
      case 'ui.showPanel': needsClick(); this.panel = a; return true;
      case 'ui.updatePanel': if (!this.panel) throw new Error('No panel is open'); this.panel = { ...this.panel, ...a }; return true;
      case 'ui.closePanel': this.panel = null; return true;
      case 'toast': return true;
      default: throw new Error('Unknown request');
    }
  }
  async until(what, why) {
    const end = Date.now() + 15000;
    for (;;) {
      const bad = this.heard.find(m => m.type === 'plugin-error' || m.type === 'load-failed');
      if (bad) assert.fail(`${this.manifest.id}: ${bad.message}\n${this.log}`);
      const got = what();
      if (got) return got;
      if (Date.now() > end) assert.fail(`${this.manifest.id}: waited for ${why}; heard ${JSON.stringify(this.heard)}\n${this.log}`);
      await new Promise(r => setTimeout(r, 5));
    }
  }
  toasts() { return this.heard.filter(m => m.op === 'toast').map(m => m.args.text); }
  async button() {
    const b = await this.until(() => this.heard.find(m => m.type === 'register-composer-button'), 'its button');
    await new Promise(r => setTimeout(r, 200)); // (the rest of its start)
    return b;
  }
  press(b) { this.clicked = true; this.send({ type: 'composer-button-click', id: b.id, event: { kind: 'composer', id: b.id } }); }
  async useMenu(message) {
    const item = await this.until(() => this.heard.find(m => m.type === 'register-context-menu-item'), 'its menu item');
    await new Promise(r => setTimeout(r, 200));
    this.clicked = true;
    const event = { kind: 'menu', id: item.id };
    if (this.manifest.permission.includes('messages') && this.allowed.includes('messages')) event.message = message;
    this.send({ type: 'context-menu-click', id: item.id, event });
  }
  control(type, id, value) { this.clicked = true; this.send({ type: 'panel-event', event: { type, id, value } }); }
  rows() { return (this.panel ? this.panel.blocks : []).filter(b => b.type === 'row'); }
}
const MESSAGE = { id: 'm1', text: 'one\n\ntwo', author: { username: 'ava', displayName: 'Ava' }, createdAt: '2026-01-01T00:00:00Z' };
// an example in Lua as it is, in C# compiled from the download's own file
const example = f => (f.endsWith('.lua') ? path.join(SDK, 'lua', f) : compile(fs.readFileSync(path.join(SDK, 'csharp', f), 'utf8')));

for (const [name, file] of [['hello.lua', () => example('hello.lua')], ['Hello.cs', () => example('Hello.cs')],
  ['the README\'s Lua plugin', () => { const f = path.join(work, 'readme.lua'); fs.writeFileSync(f, /```lua\n([\s\S]*?)```/.exec(README)[1]); return f; }],
  ['the README\'s C# plugin', () => compile(/```csharp\n([\s\S]*?)```/.exec(README)[1])]]) {
  test(`${name}: a button that says hello, and counts`, { skip }, async () => {
    const app = new App(file());
    const b = await app.button();
    app.press(b);
    await app.until(() => /^Hello from .*\(1\)$/.test(app.box), 'its hello');
    app.press(b);
    await app.until(() => /\(2\)$/.test(app.box), 'its second hello');
    assert.strictEqual(app.store.count, 2);
  });
}

for (const f of ['quote.lua', 'Quote.cs']) {
  test(`${f}: quotes a message, and says what to allow without the permission`, { skip }, async () => {
    const file = example(f);
    const off = new App(file);
    await off.useMenu(MESSAGE);
    await off.until(() => /^Turn on "Read a message" for /.test(off.toasts()[0]), 'its toast');
    assert.strictEqual(off.box, '');
    const on = new App(file, ['messages']);
    await on.useMenu(MESSAGE);
    await on.until(() => on.box, 'its quote');
    assert.strictEqual(on.box, 'Ava said:\n> one\n> two\n');
  });
}

test('snippets.lua: saves, inserts and deletes', { skip }, async () => {
  const app = new App(example('snippets.lua'));
  app.press(await app.button());
  await app.until(() => app.panel, 'its panel');
  app.control('submit', 'new', ' on my way ');
  await app.until(() => app.rows().length === 1, 'the snippet');
  app.control('click', app.rows()[0].children[0].id);
  await app.until(() => app.box && !app.panel, 'the snippet in the box and the panel closed');
  assert.strictEqual(app.box, 'on my way ');
  assert.deepStrictEqual(app.store.snippets, ['on my way']);
});

test('Notes.cs: saves a message and a note, and inserts one', { skip }, async () => {
  const app = new App(example('Notes.cs'), ['messages']);
  const b = await app.button();
  await app.useMenu(MESSAGE);
  await app.until(() => app.toasts().includes('Saved as a note.'), 'its toast');
  app.press(b);
  await app.until(() => app.rows().length === 1, 'its panel');
  app.control('submit', 'new', 'call mum');
  await app.until(() => app.rows().length === 2, 'the second note');
  app.control('click', app.rows()[0].children[1].id);
  await app.until(() => app.box === 'call mum', 'the note in the box');
});

test('what a plugin may not use, or what is not C#, is an error at its line', { skip }, () => {
  const plugin = line => `using Sunflare;\n[SunflarePlugin("x")]\npublic class X : Plugin\n{\n    public override void Load()\n    {\n        ${line}\n    }\n}\n`;
  for (const [line, says] of [['System.IO.File.Delete("a");', /isn't available to plugins/], ['new System.Net.Http.HttpClient();', /isn't available to plugins/], ['int n = "a";', /int/]]) {
    fs.writeFileSync(path.join(work, 'bad.cs'), plugin(line));
    const said = heliosc(['--plugin', 'bad.cs']);
    assert.strictEqual(said.status, 1);
    assert.match(said.stderr, /^bad\.cs\(7,\d+\): error: /m);
    assert.match(said.stderr, says);
    assert.ok(!fs.existsSync(path.join(work, 'bad.hasm')));
  }
  const none = heliosc(['--plugin', 'nothere.cs']);
  assert.strictEqual(none.status, 2);
  assert.strictEqual(none.stderr.trim().split('\n').length, 1, none.stderr);
});

test('the newest .NET here compiles a plugin into the same file as the oldest', { skip }, () => {
  // (.NET 10 has a Reverse for arrays that Sunflare's .NET 8 doesn't)
  fs.writeFileSync(path.join(work, 'same.cs'), 'using System.Linq;\nusing Sunflare;\n[SunflarePlugin("x")]\npublic class X : Plugin\n{\n    public override void Load() { Toast(string.Join(" ", "a b c".Split(\' \').Reverse())); }\n}\n');
  const files = ['Major', 'LatestMajor'].map(roll => {
    const said = heliosc(['--plugin', 'same.cs', '-o', `${roll}.hasm`], { DOTNET_ROLL_FORWARD: roll });
    assert.strictEqual(said.status, 0, said.stderr);
    return fs.readFileSync(path.join(work, `${roll}.hasm`), 'utf8');
  });
  assert.ok(files[0] === files[1]);
});

test('heliosc starts by its own name, from a folder with a space in it', { skip }, () => {
  const at = path.join(work, 'my plugins');
  fs.cpSync(SDK, at, { recursive: true });
  const start = windows ? [['cmd', ['/d', '/s', '/c', '""%SDK%\\heliosc" --plugin "my plugin.cs""']], ['powershell', ['-NoProfile', '-NonInteractive', '-Command', '& "$env:SDK\\heliosc" --plugin "my plugin.cs"']]]
    : [['sh', ['-c', '"$SDK/heliosc.sh" --plugin "my plugin.cs"']], ['sh', ['-c', 'ln -sf "$SDK/heliosc.sh" link && ./link --plugin "my plugin.cs"']]];
  for (const [program, args] of start) {
    fs.copyFileSync(path.join(SDK, 'csharp', 'Hello.cs'), path.join(work, 'my plugin.cs'));
    fs.rmSync(path.join(work, 'my plugin.hasm'), { force: true });
    const said = spawnSync(program, args, { cwd: work, encoding: 'utf8', env: { ...process.env, SDK: at }, windowsVerbatimArguments: program === 'cmd' });
    assert.ok(fs.existsSync(path.join(work, 'my plugin.hasm')), `${program}: ${said.stdout}${said.stderr}`);
  }
});

test('the download has what the README names, and nothing left over', { skip }, () => {
  const has = fs.readdirSync(SDK).sort();
  assert.deepStrictEqual(has, ['LICENSE.txt', 'README.md', 'THIRD-PARTY-NOTICES.txt', 'compiler', 'csharp', 'heliosc.cmd', 'heliosc.sh', 'lua']);
  for (const [, f] of README.matchAll(/\| `(\w+\.(?:lua|cs))`/g)) assert.ok(fs.existsSync(path.join(SDK, f.endsWith('.lua') ? 'lua' : 'csharp', f)), f);
  assert.ok(fs.existsSync(path.join(SDK, 'csharp', 'Plugins.csproj')));
});
