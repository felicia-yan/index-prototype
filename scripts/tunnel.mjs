// Starts a Cloudflare quick tunnel to this Index, and points the Vercel site's /api at it.
//
//   npm run tunnel
//
// Keep it running while you demo. The tunnel gets a new address each time it starts, so
// this rewrites vercel.json when the address changes. Commit and push vercel.json after
// that (Vercel redeploys in about a minute), and the Vercel link runs the full flow.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 8732);
const file = path.join(root, 'vercel.json');

const cf = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
cf.on('error', () => { console.error('cloudflared is not installed. Run: brew install cloudflared'); process.exit(1); });
let done = false, last = '';
cf.on('exit', code => {
  if (done) { console.log('Tunnel closed.'); process.exit(code || 0); }
  if (/429/.test(last)) console.error('Cloudflare is limiting new tunnels right now (429). Wait a few minutes and run npm run tunnel again.');
  else console.error('cloudflared stopped before the tunnel started:\n' + last.trim().split('\n').slice(-3).join('\n'));
  process.exit(1);
});
const scan = async chunk => {
  last = (last + String(chunk)).slice(-2000);
  const m = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (!m || done) return;
  done = true;
  const url = m[0];
  let before = '';
  try { before = await readFile(file, 'utf8'); } catch {}
  const config = { rewrites: [{ source: '/api/:path*', destination: `${url}/api/:path*` }] };
  const next = JSON.stringify(config, null, 2) + '\n';
  console.log(`\nTunnel: ${url}`);
  if (before === next) { console.log('vercel.json already points here.'); return; }
  await writeFile(file, next);
  console.log('Updated vercel.json. To use it on Vercel, run:');
  console.log('  git add vercel.json && git commit -m "Point Vercel at the tunnel" && git push');
  console.log('Keep this window open. Closing it closes the tunnel.\n');
};
cf.stdout.on('data', scan);
cf.stderr.on('data', scan);
process.on('SIGINT', () => { cf.kill('SIGINT'); process.exit(0); });
