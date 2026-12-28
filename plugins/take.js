// The plugin API for C# (csharp/api/) and the example plugins (lua/, csharp/) are HeliosSharp's, where they're changed and
// tested with the runtime that plugins run on; this brings the copies here up to date, before a new version of the SDK.
//   node take.js            takes them from the HeliosSharp beside this repo (or HELIOSSHARP_DIR), as its master on GitHub
//                           has them (or HELIOSSHARP_REF, another branch)
//   node take.js --check    says which files differ and changes nothing
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const helios = path.resolve(process.env.HELIOSSHARP_DIR || path.join(__dirname, '..', '..', 'HeliosSharp'));
const ref = process.env.HELIOSSHARP_REF || 'origin/master';
const git = (...args) => execFileSync('git', ['-C', helios, ...args], { maxBuffer: 1 << 28 });

// its path in HeliosSharp -> its path here
const FILES = {
  'src/HeliosSharp.Sunflare/Sunflare.cs': 'csharp/api/Sunflare.cs',
  'src/HeliosSharp.Sunflare/Lua.cs': 'csharp/api/Lua.cs',
  'examples/sunflare-plugins/hello.lua': 'lua/hello.lua',
  'examples/sunflare-plugins/quote.lua': 'lua/quote.lua',
  'examples/sunflare-plugins/snippets.lua': 'lua/snippets.lua',
  'examples/sunflare-plugins/csharp/Hello.cs': 'csharp/Hello.cs',
  'examples/sunflare-plugins/csharp/Quote.cs': 'csharp/Quote.cs',
  'examples/sunflare-plugins/csharp/Notes.cs': 'csharp/Notes.cs',
};
const theirs = f => git('show', `${ref}:${f}`).toString('utf8').replace(/\r\n/g, '\n');

// The files here that differ from HeliosSharp's; null without a HeliosSharp to look at.
function differ() {
  if (!fs.existsSync(helios)) return null;
  return Object.entries(FILES).filter(([from, to]) => {
    const at = path.join(__dirname, to);
    return !fs.existsSync(at) || fs.readFileSync(at, 'utf8').replace(/\r\n/g, '\n') !== theirs(from);
  }).map(([, to]) => to);
}

function take() {
  for (const [from, to] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(__dirname, to)), { recursive: true });
    fs.writeFileSync(path.join(__dirname, to), theirs(from));
  }
}

module.exports = { differ, git, ref, FILES };

if (require.main === module) {
  const files = differ();
  if (!files) {
    console.error(`no HeliosSharp at ${helios}: clone it beside this repo, or set HELIOSSHARP_DIR`);
    process.exit(2);
  }
  const check = process.argv.includes('--check');
  if (files.length && !check) take();
  console.log(files.length ? `${check ? 'differs' : 'taken'}: ${files.join(', ')}` : "the same as HeliosSharp's");
  if (files.length && check) process.exit(1);
}
