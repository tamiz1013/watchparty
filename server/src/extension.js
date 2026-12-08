import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// The Netflix helper: a small Chrome extension (server/extension/) that people
// download from their own WatchParty site. Its manifest lists the site's own
// address, filled in when it is downloaded, so no address lives in the code.

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A plain (uncompressed) zip archive of { name: Buffer } entries. */
export function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0, 10); // time, date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(0, 10);
    dir.writeUInt32LE(0, 12);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = Object.keys(files).length;
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dirBuf, end]);
}

/** Match patterns for the site's hostnames (any port, http or https). */
export function siteMatches(hosts) {
  const set = new Set();
  for (const h of hosts) {
    const host = String(h || '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    if (!host || !/^[a-z0-9.-]+$/.test(host)) continue;
    set.add(`*://${host}/*`);
  }
  return [...set];
}

export function helperFiles(hosts) {
  const dir = config.extensionDir;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const cs of manifest.content_scripts) {
    if (cs.matches.includes('SITE_MATCHES')) cs.matches = siteMatches(hosts);
  }
  const prefix = 'watchparty-netflix/';
  const files = {};
  const icon = path.join(config.webDir, 'icons', 'icon-192.png');
  if (fs.existsSync(icon)) files[`${prefix}icon.png`] = fs.readFileSync(icon);
  else delete manifest.icons;
  files[`${prefix}manifest.json`] = Buffer.from(JSON.stringify(manifest, null, 2));
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.endsWith('.js')) files[prefix + name] = fs.readFileSync(path.join(dir, name));
  }
  return files;
}

export function helperAvailable() {
  return fs.existsSync(path.join(config.extensionDir, 'manifest.json'));
}

export function helperZip(req) {
  let publicHost = null;
  try {
    publicHost = config.publicUrl ? new URL(config.publicUrl).hostname : null;
  } catch {
    /* not a URL */
  }
  return zip(helperFiles([req.hostname, publicHost]));
}
