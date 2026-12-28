// The plugin SDK's download, one zip for Windows, Linux and macOS:
//   target/plugin-sdk-<version>.zip     plugin-sdk-<version>/ with README.md, LICENSE.txt, THIRD-PARTY-NOTICES.txt, lua/,
//                                       csharp/, heliosc.cmd and heliosc.sh (which start the compiler) and compiler/
//   target/plugin-sdk-<version>/        the same, unpacked
//   node package.js
// The compiler is HeliosSharp's heliosc, built from the same commit take.js takes the API and the examples from. It needs
// .NET 8 or newer on the computer it runs on, so the zip has no .NET in it. Beside it, target/helios-host is the program
// that runs plugins for Sunflare, built for the tests here (test/) and not in the zip.
// Nothing is published from here: the site serves the zip from Sunflare's public/sdk/.
//
// A new version: node take.js, the number in README.md and in heliosc's own project (HeliosSharp.Compiler.Cli.csproj),
// this, and node --test.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { zip } = require('../zip.js');
const { differ, git, ref } = require('./take.js');

const target = path.join(__dirname, 'target');
const version = (/^# .* (\d+\.\d+\.\d+)$/m.exec(fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8')) || [])[1];
if (!version) fail('no version in README.md');
const stale = differ();
if (!stale) fail('no HeliosSharp to build heliosc from: clone it beside this repo, or set HELIOSSHARP_DIR');
if (stale.length) fail(`HeliosSharp's have changed since (${stale.join(', ')}): node take.js, then give the SDK a new version`);

// that commit's source in a folder of its own, whatever its checkout is on
os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
const source = path.join(target, 'heliossharp');
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(source, { recursive: true });
fs.writeFileSync(path.join(target, 'source.tar'), git('archive', ref, 'LICENSE', 'src'));
execFileSync('tar', ['-xf', '../source.tar'], { cwd: source });
fs.rmSync(path.join(target, 'source.tar'));
for (const [project, to] of [['HeliosSharp.Compiler.Cli', 'compiler'], ['HeliosSharp.PluginHost', 'helios-host']]) {
  const built = spawnSync('dotnet', ['publish', path.join(source, 'src', project), '-c', 'Release', '-o', path.join(target, to), '--nologo', '-v', 'q',
    '-p:UseAppHost=false', '-p:DebugType=none', '-p:GenerateDocumentationFile=false', '-p:ContinuousIntegrationBuild=true', '-p:NoWarn=CS0168%3BCS0649'], { stdio: 'inherit' });
  if (built.status !== 0) fail(`${project} didn't build`);
}
const compiler = path.join(target, 'compiler');
const said = spawnSync('dotnet', [path.join(compiler, 'heliosc.dll'), '--version'], { encoding: 'utf8' }).stdout.trim();
if (said !== `heliosc ${version}`) fail(`the compiler says ${said}, README.md says ${version}`);

const files = []; // [path in the zip, bytes, runs]
const add = (to, from) => files.push([to, fs.readFileSync(from), false]);
const every = folder => fs.readdirSync(folder, { recursive: true }).map(f => f.replace(/\\/g, '/')).filter(f => fs.statSync(path.join(folder, f)).isFile()).sort();
add('README.md', path.join(__dirname, 'README.md'));
add('LICENSE.txt', path.join(__dirname, 'LICENSE.txt'));
files.push(['THIRD-PARTY-NOTICES.txt', Buffer.from(notices()), false]);
for (const folder of ['lua', 'csharp']) {
  for (const f of every(path.join(__dirname, folder))) if (!/^(bin|obj)\/|\.hasm$/.test(f)) add(`${folder}/${f}`, path.join(__dirname, folder, f));
}
const needs = 'heliosc needs .NET 8 or newer: https://dotnet.microsoft.com/download';
files.push(['heliosc.cmd', Buffer.from(`@echo off\r\nwhere dotnet >nul 2>nul || (echo ${needs}>&2& exit /b 2)\r\ndotnet "%~dp0compiler\\heliosc.dll" %*\r\n`), true]);
// (.sh: with a plain heliosc beside heliosc.cmd, PowerShell takes that one and asks what to open it with)
files.push(['heliosc.sh', Buffer.from(`#!/bin/sh\ncommand -v dotnet >/dev/null 2>&1 || { echo "${needs}" >&2; exit 2; }\nhere=$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")\nexec dotnet "$here/compiler/heliosc.dll" "$@"\n`), true]);
for (const f of every(compiler)) add(`compiler/${f}`, path.join(compiler, f));

// no folder of the computer it was built on in what ships
const user = os.userInfo().username.toLowerCase();
for (const [name, bytes] of files) {
  for (const text of [bytes.toString('latin1'), bytes.toString('utf16le')]) {
    if (new RegExp(`[\\\\/]${user.replace(/[^\w]/g, '\\$&')}[\\\\/]`).test(text.toLowerCase())) fail(`${name} holds a folder of the computer it was built on`);
  }
}

const name = `plugin-sdk-${version}`, out = path.join(target, `${name}.zip`);
fs.writeFileSync(out, zip(files.map(([f, bytes, runs]) => [`${name}/${f}`, bytes, runs])));
// and unpacked, for the tests
for (const [f, bytes, runs] of files) {
  const to = path.join(target, name, f);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, bytes, { mode: runs ? 0o755 : 0o644 });
}
fs.rmSync(source, { recursive: true, force: true });
for (const [f, bytes] of files) if (!f.includes('net8.0-ref')) console.log(`${String(bytes.length).padStart(9)}  ${f}`);
console.log(`${out}  ${fs.statSync(out).size} bytes, from HeliosSharp ${git('rev-parse', '--short', ref).toString().trim()}`);

function notices() {
  const nuget = process.env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages');
  const packs = path.join(nuget, 'microsoft.netcore.app.ref');
  const pack = (fs.existsSync(packs) ? fs.readdirSync(packs) : []).filter(v => /^8\.0\.\d+$/.test(v)).sort((a, b) => a.split('.')[2] - b.split('.')[2]).pop();
  if (!pack) fail(`no .NET 8 reference pack in ${nuget}, for its licence`);
  const read = f => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const rule = '='.repeat(80);
  return [
    'The plugin SDK is under LICENSE.txt. Its compiler/ folder also has the work of others, under the licences below.',
    `${rule}\nHeliosSharp, a fork of MoonSharp (heliosc.dll, HeliosSharp.*.dll, MoonSharp.Interpreter.dll)\n${rule}\n${read(path.join(source, 'LICENSE'))}`,
    `${rule}\n.NET's compiler platform, Roslyn (Microsoft.CodeAnalysis*.dll), and .NET 8's reference assemblies (net8.0-ref/)\n${rule}\n${read(path.join(packs, pack, 'LICENSE.TXT'))}`,
    `${rule}\nWhat .NET itself uses of others\n${rule}\n${read(path.join(packs, pack, 'THIRD-PARTY-NOTICES.TXT'))}`,
  ].join('\n\n') + '\n';
}

function fail(why) {
  console.error(why);
  process.exit(1);
}
