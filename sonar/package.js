// The Sonar SDK's download, for Windows and Linux x64 in one zip:
//   target/sonar-dist/sonar-sdk-<version>.zip     sonar-sdk-<version>/ with README.md, LICENSE.txt, THIRD-PARTY-NOTICES.txt,
//                                                 include/, csharp/, node/, examples/, windows-x64/ and linux-x64/
//   node package.js [--no-build] [--linux <folder>]
// Builds the SDK for Windows at below-normal priority (unless --no-build) into a folder of its own under the target folder,
// since its flags aren't a plain build's: the C runtime built in, so sonar.dll needs no Visual C++ redistributable, and
// this PC's folders left out. <folder> has libsonar.so and sonar-cli from build-linux.sh; without it the zip is for Windows
// alone, and named so. Nothing is published from here: the site serves the zip from Sunflare's public/sdk/.
//
// A new version: node take-reader.js, then the number in Cargo.toml, include/sonar.h, csharp/Sonar.cs, node/sonar.js and
// README.md, cargo test --workspace, build-linux.sh on Linux, and this.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const root = fs.realpathSync.native(__dirname);
const target = path.join(path.resolve(root, process.env.CARGO_TARGET_DIR || 'target'), 'sonar-sdk');
const args = process.argv.slice(2);
const at = args.indexOf('--linux');
const linux = at >= 0 ? path.resolve(args[at + 1] || '') : null;
const version = (/^version = "([^"]+)"/m.exec(fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8')) || [])[1];
if (!version) fail('no version in Cargo.toml');
if (process.platform !== 'win32') fail('run this on Windows: the Linux files come from build-linux.sh');
// a fix the app's reader has since (where there's an app to look at)
const stale = require('./take-reader.js').differ();
if (stale && stale.length) fail(`the app's reader has changed since (${stale.join(', ')}): node take-reader.js, then give the SDK a new version`);

// every file that names the version says this one
for (const f of ['include/sonar.h', 'csharp/Sonar.cs', 'node/sonar.js', 'README.md']) {
  const said = [...fs.readFileSync(path.join(root, f), 'utf8').matchAll(/\b\d+\.\d+\.\d+\b/g)].map(m => m[0]);
  if (!said.length || said.some(v => v !== version)) fail(`${f} says ${said.join(', ') || 'no version'}, not ${version}`);
}

if (!args.includes('--no-build')) {
  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
  const home = os.homedir();
  const names = [[home, '~'], [process.env.CARGO_HOME || path.join(home, '.cargo'), 'cargo'], [process.env.RUSTUP_HOME || path.join(home, '.rustup'), 'rustup'], [root, '.'], [target, 'target']];
  const env = {
    ...process.env, CARGO_TARGET_DIR: target,
    CARGO_ENCODED_RUSTFLAGS: ['-Ctarget-feature=+crt-static', '-Clink-arg=/PDBALTPATH:%_PDB%', ...names.map(([folder, name]) => `--remap-path-prefix=${folder}=${name}`)].join('\x1f'),
  };
  if (spawnSync('cargo', ['build', '--release', '--locked', '-p', 'sonar-sdk'], { cwd: root, stdio: 'inherit', env }).status !== 0) fail('the build failed');
}

const files = []; // [path in the zip, bytes, runs]
const add = (to, from, runs) => files.push([to, fs.readFileSync(from), !!runs]);
const built = path.join(target, 'release');
add('windows-x64/sonar.dll', path.join(built, 'sonar.dll'));
add('windows-x64/sonar.lib', path.join(built, 'sonar.dll.lib'));
add('windows-x64/sonar-cli.exe', path.join(built, 'sonar-cli.exe'));
if (linux) {
  add('linux-x64/libsonar.so', path.join(linux, 'libsonar.so'), true);
  add('linux-x64/sonar-cli', path.join(linux, 'sonar-cli'), true);
}
// no folder of this PC or of the Linux machine in what ships
const user = os.userInfo().username.toLowerCase();
for (const [name, bytes] of files) {
  for (const text of [bytes.toString('latin1'), bytes.toString('utf16le')]) {
    if (text.toLowerCase().includes(`\\${user}\\`) || text.includes('/mnt/') || text.includes('/root/')) fail(`${name} holds a folder of the machine it was built on`);
  }
}
for (const folder of ['include', 'csharp', 'node', 'examples']) {
  for (const f of fs.readdirSync(path.join(root, folder)).sort()) add(`${folder}/${f}`, path.join(root, folder, f));
}
add('README.md', path.join(root, 'README.md'));
add('LICENSE.txt', path.join(root, 'LICENSE.txt'));
files.push(['THIRD-PARTY-NOTICES.txt', Buffer.from(notices()), false]);

const dist = path.join(root, 'target', 'sonar-dist');
fs.mkdirSync(dist, { recursive: true });
const name = `sonar-sdk-${version}${linux ? '' : '-windows'}`;
const out = path.join(dist, `${name}.zip`);
fs.writeFileSync(out, zip(files.map(([f, bytes, runs]) => [`${name}/${f}`, bytes, runs])));
for (const [f, bytes] of files) console.log(`${String(bytes.length).padStart(9)}  ${f}`);
console.log(`${out}  ${fs.statSync(out).size} bytes`);

// The licences of the crates that end up in the library and the program, each text once with the crates it's for.
function notices() {
  const crates = new Map(), texts = new Map(), left = [];
  for (const platform of ['x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu']) {
    const said = spawnSync('cargo', ['metadata', '--format-version', '1', '--locked', '--offline', '--filter-platform', platform], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (said.status !== 0) fail(`cargo metadata: ${said.stderr}`);
    const meta = JSON.parse(said.stdout);
    const node = new Map(meta.resolve.nodes.map(n => [n.id, n])), pkg = new Map(meta.packages.map(p => [p.id, p]));
    const next = [meta.packages.find(p => p.name === 'sonar-sdk').id], seen = new Set();
    while (next.length) {
      const id = next.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      // (what only runs while building, and proc macros, aren't in the files; a proc macro's licence listed too does no harm)
      for (const d of node.get(id).deps) if (d.dep_kinds.some(k => k.kind === null)) next.push(d.pkg);
      const p = pkg.get(id);
      if (p.source) crates.set(`${p.name} ${p.version}`, p);
    }
  }
  for (const [name, p] of [...crates].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const dir = path.dirname(p.manifest_path);
    const all = fs.readdirSync(dir).filter(f => /^(licen[cs]e|copying|notice|unlicense)/i.test(f) && fs.statSync(path.join(dir, f)).isFile());
    // where there's a choice, MIT
    const mit = all.filter(f => /mit/i.test(f));
    const picked = mit.length ? mit : all;
    if (!picked.length) left.push(`${name} (${p.license}, ${p.repository})`);
    for (const f of picked) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trim();
      if (!texts.has(text)) texts.set(text, []);
      texts.get(text).push(`${name} (${p.license})`);
    }
  }
  const rule = '='.repeat(80);
  const parts = ['The Sonar SDK is built with Rust (its standard library: MIT or Apache-2.0, https://github.com/rust-lang/rust) and\nthese crates, under the licences below.'];
  if (left.length) parts.push(`Under the licence they name, with no file of their own for it:\n${left.join('\n')}`);
  for (const [text, of] of texts) parts.push(`${rule}\n${of.join('\n')}\n${rule}\n${text}`);
  return parts.join('\n\n') + '\n';
}

// A zip with Unix file modes, so the Linux program can be run where it's unpacked.
function zip(list) {
  const body = [], index = [];
  let offset = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const [name, bytes, runs] of list) {
    const title = Buffer.from(name), packed = zlib.deflateRawSync(bytes, { level: 9 });
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0); // needs 2.0
    fields.writeUInt16LE(0x800, 2); // UTF-8 names
    fields.writeUInt16LE(8, 4); // deflate
    fields.writeUInt16LE(time, 6);
    fields.writeUInt16LE(date, 8);
    fields.writeUInt32LE(zlib.crc32(bytes), 10);
    fields.writeUInt32LE(packed.length, 14);
    fields.writeUInt32LE(bytes.length, 18);
    fields.writeUInt16LE(title.length, 22);
    const head = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), fields, title]);
    body.push(head, packed);
    const more = Buffer.alloc(14);
    more.writeUInt32LE(((runs ? 0o100755 : 0o100644) << 16) >>> 0, 6);
    more.writeUInt32LE(offset, 10);
    index.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x03', 'latin1'), fields, more, title]));
    offset += head.length + packed.length;
  }
  const entries = Buffer.concat(index), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(entries.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, entries, end]);
}

function fail(why) {
  console.error(why);
  process.exit(1);
}
