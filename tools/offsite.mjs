// Encrypted off-site backups (see src/offsite.js and DEPLOY.md).
//
//   node tools/offsite.mjs keygen                    → prints a new MANDATEGRC_BACKUP_KEY
//   node tools/offsite.mjs backup                    → encrypt and upload a backup now
//   node tools/offsite.mjs list                      → list backups in the bucket
//   node tools/offsite.mjs restore latest <dir>      → download, decrypt and unpack into <dir>
//   node tools/offsite.mjs restore <key> <dir>       → same, for a specific backup
//   node tools/offsite.mjs decrypt <file.enc> <dir>  → unpack a backup file you already downloaded
//
// Restore never touches the live database: it unpacks into <dir>. To put a restored copy live,
// stop the server and copy <dir>/mandate.db and <dir>/uploads into the data directory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { offsiteConfig, parseKey, runOffsiteBackup, listBackups, downloadBackup, decryptBackup, untar } from '../src/offsite.js';

const [cmd, a, b] = process.argv.slice(2);
const dataDir = path.resolve(process.env.MANDATEGRC_DATA_DIR || process.env.MANDATE_DATA_DIR || 'data');
const fail = (m) => { console.error(`✖ ${m}`); process.exit(1); };
const config = () => {
  let c;
  try { c = offsiteConfig(); } catch (e) { fail(e.message); }
  if (!c) fail('Off-site backup is not configured. Set the MANDATEGRC_BACKUP_* variables (see DEPLOY.md).');
  return c;
};
const unpack = (buf, key, dir) => {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail(`${dir} is not empty. Choose an empty folder.`);
  const names = untar(decryptBackup(buf, key), dir);
  console.log(`Restored ${names.length} file(s) into ${path.resolve(dir)}`);
};

try {
  if (cmd === 'keygen') {
    console.log(crypto.randomBytes(32).toString('base64'));
    console.error('Store this key in your password manager. Without it the backups cannot be decrypted.');
  } else if (cmd === 'backup') {
    const r = await runOffsiteBackup(dataDir, config());
    console.log(`Uploaded ${r.key} (${(r.bytes / 1024).toFixed(0)} KB, ${r.files} file(s))`);
  } else if (cmd === 'list') {
    const items = await listBackups(config());
    for (const i of items) console.log(`${i.key}  ${(i.size / 1024).toFixed(0)} KB  ${i.lastModified}`);
    console.log(`${items.length} backup(s)`);
  } else if (cmd === 'restore' && a && b) {
    const c = config();
    let key = a;
    if (a === 'latest') {
      const items = await listBackups(c);
      if (!items.length) fail('The bucket has no backups yet.');
      key = items.at(-1).key;
    }
    console.log(`Downloading ${key}…`);
    unpack(await downloadBackup(c, key), c.key, b);
  } else if (cmd === 'decrypt' && a && b) {
    unpack(fs.readFileSync(a), parseKey(process.env.MANDATEGRC_BACKUP_KEY || ''), b);
  } else {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  fail(e.message);
}
