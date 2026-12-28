// What the Sonar SDK is handed out as, for Windows and Linux x64, in target/sonar-dist/:
//   sonar-sdk-<version>.zip          everything: README.md, LICENSE.txt, THIRD-PARTY-NOTICES.txt, CMakeLists.txt, include/,
//                                    csharp/, node/, examples/, windows-x64/ and linux-x64/ (and the same unpacked, beside it)
//   sunflare-sonar-<version>.tgz     the package for Node.js and Electron: npm install <it>
//   Sunflare.Sonar.<version>.nupkg   the package for .NET
//   node package.js [--no-build] [--linux <folder>]
// Builds the SDK for Windows at below-normal priority (unless --no-build) into a folder of its own under the target folder,
// since its flags aren't a plain build's: the C runtime built in, so sonar.dll needs no Visual C++ redistributable, and
// this PC's folders left out. <folder> has libsonar.so, libsonar.a and sonar-cli from build-linux.sh; without it there's a zip
// for Windows alone, named so, and no packages. Nothing is published from here: the files go on the repo's releases page, as
// sonar-<version>, and the site serves them from Sunflare's public/sdk/.
//
// A new version: node take-reader.js, then the number in Cargo.toml and in the files listed below (NAMES_IT), cargo test
// --workspace, build-linux.sh on Linux, this, and node --test, which tries what came out.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { zip, tgz } = require('../zip.js');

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
const NAMES_IT = ['include/sonar.h', 'csharp/Sonar.cs', 'csharp/Sunflare.Sonar.csproj', 'node/sonar.js', 'node/sonar.d.ts', 'node/package.json', 'CMakeLists.txt', 'README.md'];
for (const f of NAMES_IT) {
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
  // the static library first: the plain build after it leaves its sonar.lib alone (its own is sonar.dll.lib)
  for (const what of [['rustc', '--lib', '--crate-type', 'staticlib'], ['build']]) {
    if (spawnSync('cargo', [...what, '--release', '--locked', '-p', 'sonar-sdk'], { cwd: root, stdio: 'inherit', env }).status !== 0) fail('the build failed');
  }
}

const files = []; // [path in the zip, bytes, runs]
const add = (to, from, runs) => files.push([to, fs.readFileSync(from), !!runs]);
const built = path.join(target, 'release');
add('windows-x64/sonar.dll', path.join(built, 'sonar.dll'));
add('windows-x64/sonar.lib', path.join(built, 'sonar.dll.lib'));
add('windows-x64/sonar-static.lib', path.join(built, 'sonar.lib'));
add('windows-x64/sonar-cli.exe', path.join(built, 'sonar-cli.exe'));
if (linux) {
  add('linux-x64/libsonar.so', path.join(linux, 'libsonar.so'), true);
  add('linux-x64/libsonar.a', path.join(linux, 'libsonar.a'));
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
  for (const f of fs.readdirSync(path.join(root, folder)).sort()) if (f !== 'bin' && f !== 'obj') add(`${folder}/${f}`, path.join(root, folder, f));
}
for (const f of ['CMakeLists.txt', 'README.md', 'LICENSE.txt']) add(f, path.join(root, f));
files.push(['THIRD-PARTY-NOTICES.txt', Buffer.from(notices()), false]);

const dist = path.join(root, 'target', 'sonar-dist');
const name = `sonar-sdk-${version}${linux ? '' : '-windows'}`;
fs.rmSync(dist, { recursive: true, force: true });
for (const [f, bytes] of files) {
  const to = path.join(dist, name, f);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes);
  console.log(`${String(bytes.length).padStart(9)}  ${f}`);
}
fs.writeFileSync(path.join(dist, `${name}.zip`), zip(files.map(([f, bytes, runs]) => [`${name}/${f}`, bytes, runs])));
if (linux) {
  // sonar.js finds the program in the folders beside it
  const inNpm = f => (f.startsWith('node/') ? f.slice(5) : /sonar-cli|^[^/]+\.(md|txt)$/.test(f) && f !== 'CMakeLists.txt' ? f : null);
  fs.writeFileSync(path.join(dist, `sunflare-sonar-${version}.tgz`), tgz(files.filter(([f]) => inNpm(f)).map(([f, bytes, runs]) => [`package/${inNpm(f)}`, bytes, runs])));
  const work = path.join(root, 'target', 'sonar-dotnet');
  const pack = ['pack', path.join(root, 'csharp', 'Sunflare.Sonar.csproj'), '-c', 'Release', '--nologo', '-v', 'quiet', '--artifacts-path', work, '-o', dist, `-p:SonarSdk=${path.join(dist, name).replace(/\\/g, '/')}`];
  if (spawnSync('dotnet', pack, { cwd: root, stdio: 'inherit' }).status !== 0) fail('dotnet pack failed');
}
for (const f of fs.readdirSync(dist).filter(f => f !== name)) console.log(`${path.join(dist, f)}  ${fs.statSync(path.join(dist, f)).size} bytes`);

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

function fail(why) {
  console.error(why);
  process.exit(1);
}
