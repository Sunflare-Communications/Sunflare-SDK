// The reader (reader/) is the one in Sunflare's desktop app. Its home is there (Sunflare-RS, crates/sonar), where it's
// changed and tested; this brings the copy here up to date, before a new version of the SDK.
//   node take-reader.js            takes it from the Sunflare-RS beside this repo (or SUNFLARE_RS_DIR), as its main on
//                                  GitHub has it (or SUNFLARE_RS_REF, another branch)
//   node take-reader.js --check    says which files differ and changes nothing
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const app = path.resolve(process.env.SUNFLARE_RS_DIR || path.join(__dirname, '..', '..', 'Sunflare-RS'));
const from = `${process.env.SUNFLARE_RS_REF || 'origin/main'}:crates/sonar`;
const here = path.join(__dirname, 'reader');
const git = (...args) => execFileSync('git', ['-C', app, ...args], { maxBuffer: 1 << 26 });
const list = () => git('ls-tree', '-r', '--name-only', from).toString().split('\n').filter(Boolean);

// The files that differ from the app's, by their path in reader/; null without a Sunflare-RS to look at.
function differ() {
  if (!fs.existsSync(app)) return null; // (asked of git, since the checkout may be on another branch)
  const theirs = list();
  const ours = fs.readdirSync(here, { recursive: true }).map(f => f.replace(/\\/g, '/')).filter(f => fs.statSync(path.join(here, f)).isFile());
  return [...new Set([...theirs, ...ours])].sort().filter(f => !theirs.includes(f) || !ours.includes(f) || !git('show', `${from}/${f}`).equals(fs.readFileSync(path.join(here, f))));
}

function take() {
  const files = list();
  fs.rmSync(here, { recursive: true, force: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(here, f)), { recursive: true });
    fs.writeFileSync(path.join(here, f), git('show', `${from}/${f}`));
  }
}

module.exports = { differ };

if (require.main === module) {
  const files = differ();
  if (!files) {
    console.error(`no Sunflare-RS at ${app}: clone it beside this repo, or set SUNFLARE_RS_DIR`);
    process.exit(2);
  }
  const check = process.argv.includes('--check');
  if (files.length && !check) take();
  console.log(files.length ? `${check ? 'differs' : 'taken'}: ${files.join(', ')}` : "the same as the app's");
  if (files.length && check) process.exit(1);
}
