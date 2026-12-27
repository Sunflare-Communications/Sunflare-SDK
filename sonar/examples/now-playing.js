// What plays on this computer, a line for each change. Space plays or pauses, n is the next song, p the one before,
// q ends it.  node now-playing.js
'use strict';
const path = require('path');
const { Sonar } = require(path.join(__dirname, '..', 'node', 'sonar.js'));

const sonar = new Sonar().start();
const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

sonar.on('media', m => {
  if (!m) return console.log('nothing plays');
  console.log(`${m.playing ? 'playing' : 'paused '} ${m.title} by ${m.artist}, ${clock(sonar.position)} of ${clock(m.duration)} (${m.appName})`);
});
sonar.on('art', a => console.log(a.picture ? `  its cover: ${a.type}, ${a.picture.length} bytes` : '  it has no cover'));
sonar.on('end', err => { console.error('Sonar ended', err || ''); process.exit(1); });

if (process.stdin.isTTY) {
  const buttons = { ' ': 'playpause', n: 'next', p: 'previous' };
  process.stdin.setRawMode(true).setEncoding('utf8').on('data', async key => {
    if (key === 'q' || key === '\u0003') { sonar.stop(); process.exit(0); }
    if (buttons[key] && !(await sonar.press(buttons[key]))) console.log(`  the player didn't take ${buttons[key]}`);
  });
}
