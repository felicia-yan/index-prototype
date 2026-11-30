// Puts the owner account back to the start of the demo:
// every browser signed out (it opens on the landing page), no folder or repo connected
// (the setup popup shows), Carolyn's two questions waiting,
// both overlaps open, both out-of-date flags showing, and no answers or cards yet.
// Slack stays connected. Stop Index first, run this, then start Index again.
import { readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(root, '.env')); } catch {}
const dir = process.env.INDEX_DATA_DIR ? path.resolve(process.env.INDEX_DATA_DIR) : path.join(root, '.index-data');
const read = async (f, d) => { try { return JSON.parse(await readFile(path.join(dir, f), 'utf8')); } catch { return d; } };
const write = (f, v) => writeFile(path.join(dir, f), JSON.stringify(v, null, 2));

const profile = await read('profile.json', {});
await write('profile.json', { ...profile, setupDone: false });
await write('folders.json', []);
await write('github.json', []);
const inbox = await read('inbox.json', []);
await write('inbox.json', inbox.map(({ answer, answeredAt, passedTo, passedAt, ...q }) => ({ ...q, status: 'needs-you' })));
const overlaps = await read('overlaps.json', []);
await write('overlaps.json', overlaps.map(o => ({ ...o, dismissed: false })));
const stale = await read('stale.json', {});
for (const [k, v] of Object.entries(stale)) { if (v.by === 'Index' && v.at?.startsWith('2026-11-30T09:00')) delete v.resolved; else delete stale[k]; }
await write('stale.json', stale);
await write('workstreams.json', JSON.parse(await readFile(path.join(root, 'scripts/workstreams-seed.json'), 'utf8')));
await rm(path.join(dir, 'known.json'), { force: true });
await rm(path.join(dir, 'cards.json'), { force: true });
// Accounts people created while you practiced, and their workspaces.
await rm(path.join(dir, 'users.json'), { force: true });
await rm(path.join(dir, 'accounts'), { recursive: true, force: true });
// A new session secret signs out every browser, so the demo starts on the landing page.
if (!process.env.INDEX_SESSION_SECRET) await rm(path.join(dir, 'session-secret'), { force: true });
console.log('Demo reset. Start Index with npm start.');
