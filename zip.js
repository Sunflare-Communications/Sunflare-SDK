// For the SDKs that are downloaded as one file (sonar/package.js, plugins/package.js).
const zlib = require('zlib');

// A zip of [name, bytes, whether it runs], with Unix file modes, so what runs can be run where it's unpacked.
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

// The same list as a .tgz, the form npm installs. (npm pack on Windows would lose which files run.)
function tgz(list) {
  const parts = [];
  for (const [name, bytes, runs] of list) {
    if (Buffer.byteLength(name) > 100) throw new Error(`too long a name for a .tgz: ${name}`);
    const head = Buffer.alloc(512);
    const octal = (n, at, length) => head.write(n.toString(8).padStart(length - 1, '0'), at, 'latin1');
    head.write(name, 0);
    octal(runs ? 0o755 : 0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(bytes.length, 124, 12);
    octal(Math.floor(Date.now() / 1000), 136, 12);
    head.write(' '.repeat(8) + '0', 148, 'latin1'); // a file; the sum counts its own place as spaces
    head.write('ustar\x0000', 257, 'latin1');
    head.write(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    parts.push(head, bytes, Buffer.alloc(-bytes.length & 511));
  }
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]), { level: 9 });
}

module.exports = { zip, tgz };
