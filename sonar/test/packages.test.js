'use strict';
// What package.js made (target/sonar-dist), used as the README says, each in an empty project of its own: installed, built,
// and run until it says what plays, or that nothing does. Run package.js first; what a computer has no tools for is passed
// over. On Linux it needs a session bus (dbus-run-session).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DIST = path.join(__dirname, '..', 'target', 'sonar-dist');
const { version } = require('../node/package.json');
const SDK = path.join(DIST, `sonar-sdk-${version}`).replace(/\\/g, '/');
const windows = process.platform === 'win32';
const packaged = fs.existsSync(path.join(DIST, `sunflare-sonar-${version}.tgz`));
const has = (program, ...args) => spawnSync(program, args, { stdio: 'ignore' }).status === 0;
const skip = what => (!packaged ? 'node sonar/package.js first' : what);
const all = { concurrency: true, skip: skip(false) };

function project(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function run(dir, program, ...args) {
  return new Promise((resolve, reject) => {
    // (npm is a .cmd on Windows, which only cmd starts)
    const [first, ...rest] = windows && program === 'npm' ? ['cmd', '/d', '/c', 'npm', ...args] : [program, ...args];
    const child = spawn(first, rest, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1' } });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', d => (said += d));
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(said) : reject(new Error(`${program} ${args.join(' ')} ended with ${code}\n${said}`))));
  });
}

const HEARD = new RegExp(`sonar ${version.replace(/\./g, '\\.')} hears (a song|nothing)`);

test('the packages', all, async t => {
  await Promise.all([
    t.test('Node.js: npm install, require and import', async t => {
      const body = "const sonar = new Sonar({ art: false }).start(); sonar.once('media', m => { console.log(`sonar ${VERSION} hears ${m ? 'a song' : 'nothing'}`); sonar.stop(); });";
      const dir = project(t, { 'package.json': '{}', 'a.js': `const { Sonar, VERSION } = require('sunflare-sonar'); ${body}`, 'b.mjs': `import { Sonar, VERSION } from 'sunflare-sonar'; ${body}` });
      await run(dir, 'npm', 'install', '--offline', '--no-audit', '--no-fund', path.join(DIST, `sunflare-sonar-${version}.tgz`));
      for (const said of await Promise.all(['a.js', 'b.mjs'].map(f => run(dir, process.execPath, f)))) assert.match(said, HEARD);
    }),

    t.test('.NET: dotnet add package', { skip: !has('dotnet', '--version') && 'no .NET SDK' }, async t => {
      const dir = project(t, {
        // (packages go in a folder of the test's own, so this one isn't kept in the computer's cache under its version)
        'nuget.config': `<configuration><packageSources><clear /><add key="here" value="${DIST}" /></packageSources><config><add key="globalPackagesFolder" value="packages" /></config></configuration>`,
        'app.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net${spawnSync('dotnet', ['--version'], { encoding: 'utf8' }).stdout.split('.')[0]}.0</TargetFramework><UseAppHost>true</UseAppHost></PropertyGroup><ItemGroup><PackageReference Include="Sunflare.Sonar" Version="${version}" /></ItemGroup></Project>`,
        'app.cs': 'using System; using System.Threading; using Sunflare.Sonar; class P { static void Main() { var got = new ManualResetEvent(false); var s = new SonarClient(); s.MediaChanged += m => { Console.WriteLine("sonar " + SonarClient.Version + " hears " + (m == null ? "nothing" : "a song")); got.Set(); }; s.Start(); got.WaitOne(20000); s.Dispose(); } }',
      });
      await run(dir, 'dotnet', 'build', '--nologo', '-v', 'quiet', '-o', 'out');
      assert.match(await run(dir, 'dotnet', path.join('out', 'app.dll')), HEARD);
    }),

    t.test('C: Sonar inside the program, with CMake and by hand', { skip: !has('cmake', '--version') && 'no CMake' }, async t => {
      const dir = project(t, {
        'CMakeLists.txt': `cmake_minimum_required(VERSION 3.15)\nproject(app C)\nadd_subdirectory("${SDK}" sonar)\nadd_executable(app app.c)\ntarget_link_libraries(app sonar)\nadd_executable(app-static app.c)\ntarget_link_libraries(app-static sonar)\nset_property(TARGET app-static PROPERTY MSVC_RUNTIME_LIBRARY MultiThreaded)\nfile(GENERATE OUTPUT "$<CONFIG>.txt" CONTENT "$<TARGET_FILE:app>\\n$<TARGET_FILE:app-static>")\n`,
        'app.c': '#include <stdio.h>\n#include "sonar.h"\nint main(void) { sonar *s = sonar_open(NULL); const sonar_event *e = s ? sonar_next(s, 20000) : NULL; if (!e) return 1; printf("sonar %s hears %s\\n", sonar_version(), e->kind == SONAR_MEDIA ? "a song" : "nothing"); sonar_free(s); return 0; }\n',
      });
      await run(dir, 'cmake', '-S', '.', '-B', 'out', '-DCMAKE_BUILD_TYPE=Release');
      await run(dir, 'cmake', '--build', 'out', '--config', 'Release');
      for (const app of fs.readFileSync(path.join(dir, 'out', 'Release.txt'), 'utf8').split(/\r?\n/)) {
        assert.ok(!fs.readdirSync(path.dirname(app)).some(f => /\.(dll|so)$/.test(f)), 'nothing beside it');
        assert.match(await run(dir, app), HEARD);
      }
    }),

    t.test('sonar-cli, for any other language', async () => {
      const said = JSON.parse(await run(SDK, path.join(SDK, windows ? 'windows-x64/sonar-cli.exe' : 'linux-x64/sonar-cli'), '--once'));
      assert.ok(['media', 'nothing'].includes(said.event));
    }),
  ]);
});

test('the types say what sonar.js has', () => {
  const types = fs.readFileSync(path.join(__dirname, '..', 'node', 'sonar.d.ts'), 'utf8');
  const { Sonar, ...rest } = require('../node/sonar.js');
  const own = Object.getOwnPropertyNames(Sonar.prototype).filter(n => n !== 'constructor' && !n.startsWith('_'));
  for (const n of [...own, ...Object.keys(rest)]) assert.match(types, new RegExp(`\\b${n}\\b[(:]`), n);
  for (const b of rest.BUTTONS) assert.ok(types.includes(`'${b}'`), b);
});
