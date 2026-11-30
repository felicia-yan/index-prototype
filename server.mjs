// Index server. Serves the page and answers asks from each account's own sources.
//
//   npm start -- ~/Documents/notes ~/code/specs
//
// Accounts, in order of what is configured:
// - Supabase (SUPABASE_URL + SUPABASE_ANON_KEY): people sign up with email and password, and
//   each account gets its own workspace: folders, GitHub repos, Slack, known answers, cards.
//   The first account to sign up (or INDEX_OWNER_EMAIL) is the owner, and inherits the
//   sources in .env and any data from before accounts existed.
// - INDEX_PASSWORD (and optional INDEX_USERNAME): one shared login for the owner workspace.
// - Neither, on your own machine: no sign-in; you are the owner.
//
// ANTHROPIC_API_KEY turns on drafted answers for everyone.

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { publicCard } from './slack.mjs';
import { Workspace, hasKey, MAX_UPLOAD_BYTES } from './workspace.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch {}

const PORT = Number(process.env.PORT || 8732);
// On a hosted server (Render), set INDEX_HOSTED=1. Index then listens on all interfaces,
// never reads paths on the server's disk, and takes folders only as browser uploads.
const HOSTED = process.env.INDEX_HOSTED === '1';
const HOST = process.env.HOST || (HOSTED ? '0.0.0.0' : '127.0.0.1');
const PASSWORD = process.env.INDEX_PASSWORD || '';
const USERNAME = (process.env.INDEX_USERNAME || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || '';
const SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);
const AUTH = SUPABASE ? 'supabase' : PASSWORD ? 'password' : 'open';
// Sites allowed to send requests here besides this server itself, like the Vercel site that
// forwards /api to this laptop. Comma-separated; * matches one part of a name.
const ALLOWED_ORIGINS = (process.env.INDEX_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
  .map(o => new RegExp('^' + o.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+') + '$', 'i'));
const allowedOrigin = origin => ALLOWED_ORIGINS.some(r => r.test(origin));
const DATA_DIR = process.env.INDEX_DATA_DIR ? path.resolve(process.env.INDEX_DATA_DIR) : path.join(ROOT, '.index-data');

// ---------- Session secret: from .env, or a random one kept on disk ----------

async function sessionSecret() {
  if (process.env.INDEX_SESSION_SECRET) return process.env.INDEX_SESSION_SECRET;
  const file = path.join(DATA_DIR, 'session-secret');
  try { return (await readFile(file, 'utf8')).trim(); } catch {}
  const secret = crypto.randomBytes(32).toString('hex');
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(file, secret, { mode: 0o600 });
  return secret;
}
const SESSION_SECRET = await sessionSecret();
// Changes whenever the session secret does (demo:reset makes a new one), so the page knows
// a remembered sign-in no longer counts and starts on the landing page.
const EPOCH = crypto.createHash('sha256').update('epoch:' + SESSION_SECRET).digest('hex').slice(0, 12);

// ---------- Workspaces ----------

const OWNER_FILE = path.join(DATA_DIR, 'owner.json');
let ownerId = (await readJSON(OWNER_FILE, {})).id || '';
const workspaces = new Map(); // account id -> Promise<Workspace>

async function readJSON(file, fallback) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; } }

function workspaceFor(id) {
  if (!workspaces.has(id)) {
    const owner = id === 'owner' || id === ownerId;
    const dir = owner ? DATA_DIR : path.join(DATA_DIR, 'accounts', id.replace(/[^A-Za-z0-9-]/g, ''));
    // Only the owner may pick folders on this machine. Everyone else uploads them.
    workspaces.set(id, new Workspace({ id, dir, owner, hosted: HOSTED || !owner, argFolders: process.argv.slice(2) }).load());
  }
  return workspaces.get(id);
}

// The first Supabase account (or INDEX_OWNER_EMAIL) becomes the owner.
async function claimOwner(user) {
  const wanted = (process.env.INDEX_OWNER_EMAIL || '').trim().toLowerCase();
  if (ownerId) return;
  if (wanted && user.email.toLowerCase() !== wanted) return;
  ownerId = user.id;
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(OWNER_FILE, JSON.stringify({ id: user.id, email: user.email, at: new Date().toISOString() }, null, 2));
  console.log(`Owner account: ${user.email}`);
}

// ---------- Accounts on this server (when Supabase isn't set up) ----------
//
// People create an account with name, email, and password. Passwords are kept only as
// scrypt hashes. Each account gets its own workspace, like a Supabase account would.

const USERS_FILE = path.join(DATA_DIR, 'users.json');
let USERS = await readJSON(USERS_FILE, []);
const saveUsers = async () => { await mkdir(DATA_DIR, { recursive: true }); await writeFile(USERS_FILE, JSON.stringify(USERS, null, 2), { mode: 0o600 }); };
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(password), salt, 64).toString('hex') };
}
function checkPassword(user, password) {
  const { hash } = hashPassword(password, user.salt);
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}

// ---------- Sessions ----------

const SESSION_DAYS = 14;
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url');
function makeSession(account) {
  const payload = Buffer.from(JSON.stringify({ id: account.id, email: account.email || '', exp: Date.now() + SESSION_DAYS * 86_400_000 })).toString('base64url');
  return `v2.${payload}.${sign(payload)}`;
}
function sessionFrom(req) {
  if (AUTH === 'open') return { id: 'owner', email: '' };
  const raw = String(req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith('index_session='));
  if (!raw) return null;
  const [v, payload, mac] = decodeURIComponent(raw.slice('index_session='.length)).split('.');
  if (v !== 'v2' || !payload || !mac) return null;
  const good = sign(payload);
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (s.exp < Date.now()) return null;
    if (AUTH === 'password' && s.id !== 'owner' && !USERS.some(u => u.id === s.id)) return null;
    return s;
  } catch { return null; }
}
function cookie(req, value, maxAge) {
  const secure = HOSTED || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `index_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
const attempts = new Map(); // ip -> [timestamps]
function tooMany(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const list = (attempts.get(ip) || []).filter(t => now - t < 10 * 60_000);
  list.push(now);
  attempts.set(ip, list);
  return list.length > 10;
}
function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------- Supabase Auth (email and password) ----------

async function supabase(pathname, payload) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/auth/v1/${pathname}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${SUPABASE_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch { return { error: 'Could not reach Supabase. Check SUPABASE_URL.' }; }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error_description || data.msg || data.message || data.error || `Supabase returned ${res.status}.`;
    return { error: /invalid login/i.test(msg) ? 'That email or password is not right.' : /already registered|already exists/i.test(msg) ? 'An account with that email already exists. Sign in instead.' : /not confirmed/i.test(msg) ? 'Confirm your email first. Supabase sent you a link.' : msg };
  }
  return data;
}

const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

// ---------- HTTP helpers ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
const PUBLIC = new Set(['index.html', 'icons', 'people']);

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function body(req, limit = 100_000) {
  let s = '';
  for await (const part of req) { s += part; if (s.length > limit) throw new Error('That request is too large.'); }
  return JSON.parse(s || '{}');
}

async function status(ws, session) {
  return {
    ...(await ws.status()),
    auth: AUTH,
    epoch: EPOCH,
    signupOpen: AUTH !== 'open',
    passwordSet: AUTH !== 'open',
    usernameSet: AUTH === 'password' && Boolean(USERNAME),
    account: { email: session.email || '', owner: ws.owner, name: ws.profile.name, setupDone: ws.profile.setupDone },
  };
}

// Opens the Mac's own folder chooser and returns the folder the person picked.
function chooseFolder() {
  const script = 'POSIX path of (choose folder with prompt "Choose a folder for Index to read")';
  return new Promise(resolve => {
    execFile('osascript', ['-e', script], { timeout: 5 * 60_000 }, (err, stdout, stderr) => {
      if (err) {
        if (/-128|User canceled/i.test(String(stderr))) return resolve({ cancelled: true });
        return resolve({ error: 'Could not open the folder chooser. Type the path instead.' });
      }
      resolve({ path: stdout.trim().replace(/\/$/, '') });
    });
  });
}

// ---------- Routes ----------

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // Other websites open in your browser can send requests to this server. Only accept
    // writes from this page itself, as JSON.
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      const own = origin && (new URL(origin).host === req.headers.host || allowedOrigin(origin));
      if (!own || !String(req.headers['content-type'] || '').startsWith('application/json')) {
        return send(res, 403, { error: 'Requests must come from the Index page.' });
      }
    }

    // --- signing in ---
    if (url.pathname === '/api/auth/signup' && req.method === 'POST') {
      if (AUTH === 'open') return send(res, 400, { error: 'This Index has no sign-in, so there are no accounts to create.' });
      if (tooMany(req)) return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
      const { email, password, name } = await body(req);
      const e = String(email || '').trim().toLowerCase();
      if (!validEmail(e)) return send(res, 400, { error: 'Enter your email.' });
      if (String(password || '').length < 8) return send(res, 400, { error: 'Use a password with at least 8 characters.' });
      if (!SUPABASE) {
        if (USERS.some(u => u.email === e) || e === USERNAME.toLowerCase()) return send(res, 400, { error: 'An account with that email already exists. Sign in instead.' });
        const user = { id: crypto.randomUUID(), email: e, name: String(name || '').trim().slice(0, 60), ...hashPassword(password), at: new Date().toISOString() };
        USERS.push(user);
        await saveUsers();
        const ws = await workspaceFor(user.id);
        if (user.name) await ws.setProfile({ name: user.name });
        const session = { id: user.id, email: user.email };
        res.setHeader('set-cookie', cookie(req, makeSession(session), SESSION_DAYS * 86_400));
        return send(res, 200, await status(ws, session));
      }
      const data = await supabase('signup', { email: e, password, data: { name: String(name || '').trim().slice(0, 60) } });
      if (data.error) return send(res, 400, { error: data.error });
      const user = data.user || (data.id ? data : null);
      if (!data.access_token) return send(res, 200, { confirm: true, email: e });
      await claimOwner(user);
      const ws = await workspaceFor(user.id);
      if (name && !ws.profile.name) await ws.setProfile({ name });
      const session = { id: user.id, email: user.email };
      res.setHeader('set-cookie', cookie(req, makeSession(session), SESSION_DAYS * 86_400));
      return send(res, 200, await status(ws, session));
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      if (AUTH === 'open') { const s = { id: 'owner', email: '' }; return send(res, 200, await status(await workspaceFor('owner'), s)); }
      if (tooMany(req)) return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
      const { password, username, email } = await body(req);
      if (AUTH === 'supabase') {
        const e = String(email || username || '').trim().toLowerCase();
        if (!validEmail(e) || !password) return send(res, 400, { error: 'Enter your email and password.' });
        const data = await supabase('token?grant_type=password', { email: e, password });
        if (data.error) return send(res, 401, { error: data.error });
        await claimOwner(data.user);
        const ws = await workspaceFor(data.user.id);
        if (!ws.profile.name && data.user.user_metadata?.name) await ws.setProfile({ name: data.user.user_metadata.name });
        const session = { id: data.user.id, email: data.user.email };
        res.setHeader('set-cookie', cookie(req, makeSession(session), SESSION_DAYS * 86_400));
        return send(res, 200, await status(ws, session));
      }
      const who = String(username || email || '').trim().toLowerCase();
      const account = USERS.find(u => u.email === who);
      if (account) {
        if (!checkPassword(account, password)) return send(res, 401, { error: 'That email or password is not right.' });
        const ws = await workspaceFor(account.id);
        const session = { id: account.id, email: account.email };
        res.setHeader('set-cookie', cookie(req, makeSession(session), SESSION_DAYS * 86_400));
        return send(res, 200, await status(ws, session));
      }
      const userOk = !USERNAME || who === USERNAME.toLowerCase();
      if (!passwordMatches(password) || !userOk) return send(res, 401, { error: 'That username or password is not right.' });
      const session = { id: 'owner', email: USERNAME };
      res.setHeader('set-cookie', cookie(req, makeSession(session), SESSION_DAYS * 86_400));
      return send(res, 200, await status(await workspaceFor('owner'), session));
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      res.setHeader('set-cookie', cookie(req, '', 0));
      return send(res, 200, { ok: true });
    }

    const session = url.pathname.startsWith('/api/') ? sessionFrom(req) : null;
    if (url.pathname.startsWith('/api/') && !session) {
      // Signed out, the page only learns how to sign in.
      if (url.pathname === '/api/status') return send(res, 200, { locked: true, epoch: EPOCH, hosted: HOSTED, auth: AUTH, signupOpen: AUTH !== 'open', passwordSet: true, usernameSet: AUTH === 'password' && Boolean(USERNAME) });
      return send(res, 401, { error: 'Sign in to use your account.', locked: true });
    }
    const ws = session ? await workspaceFor(session.id) : null;
    const ok = async () => send(res, 200, await status(ws, session));

    if (url.pathname === '/api/status') return ok();

    // --- setup and profile ---
    if (url.pathname === '/api/profile' && req.method === 'POST') {
      const { name, setupDone } = await body(req);
      await ws.setProfile({ name, setupDone });
      return ok();
    }

    // --- questions for this account, overlaps, out-of-date docs ---
    if (url.pathname === '/api/inbox/answer' && req.method === 'POST') {
      const { id, answer } = await body(req);
      const problem = await ws.answerInbox(id, answer);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/inbox/pass' && req.method === 'POST') {
      const { id, to } = await body(req);
      const problem = await ws.passInbox(id, to);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/overlaps/dismiss' && req.method === 'POST') {
      const { id, dismissed } = await body(req);
      await ws.dismissOverlap(id, dismissed !== false);
      return ok();
    }
    if (url.pathname === '/api/workstreams/watch' && req.method === 'POST') {
      const { id, watch } = await body(req);
      await ws.watchStream(id, watch !== false);
      return ok();
    }
    if (url.pathname === '/api/workstreams' && req.method === 'POST') {
      const { name, desc } = await body(req);
      const problem = await ws.newStream(name, desc);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/stale/resolve' && req.method === 'POST') {
      const { key } = await body(req);
      await ws.resolveStale(key);
      return ok();
    }

    // --- team ---
    if (url.pathname === '/api/team' && req.method === 'POST') {
      const problem = await ws.addTeammate(await body(req));
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/team/remove' && req.method === 'POST') {
      const { name } = await body(req);
      await ws.removeTeammate(name);
      return ok();
    }

    // --- folders ---
    if (url.pathname === '/api/uploads' && req.method === 'POST') {
      let data;
      try { data = await body(req, MAX_UPLOAD_BYTES * 1.4); } catch { return send(res, 413, { error: 'That folder is too large to upload. Try a smaller one.' }); }
      const problem = await ws.saveUpload(data.name, data.files);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/folders' && req.method === 'POST') {
      if (ws.hosted) return send(res, 403, { error: 'Upload a folder instead.' });
      const { path: p } = await body(req);
      if (!p || !String(p).trim()) return send(res, 400, { error: 'Enter a folder path.' });
      const problem = await ws.addFolder(p);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/folders/pick' && req.method === 'POST') {
      if (ws.hosted) return send(res, 403, { error: 'Upload a folder instead.' });
      if (process.platform !== 'darwin') return send(res, 400, { error: 'The folder chooser works on macOS. Type the path instead.' });
      const picked = await chooseFolder();
      if (picked.cancelled) return send(res, 200, { cancelled: true });
      if (picked.error) return send(res, 400, { error: picked.error });
      const problem = await ws.addFolder(picked.path);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/folders/remove' && req.method === 'POST') {
      const { path: p } = await body(req);
      await ws.removeFolder(p);
      return ok();
    }

    // --- GitHub ---
    if (url.pathname === '/api/github/repos' && req.method === 'POST') {
      const { repo, token } = await body(req);
      const problem = await ws.addRepo(repo, token);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/github/repos/remove' && req.method === 'POST') {
      const { repo } = await body(req);
      await ws.removeRepo(repo);
      return ok();
    }
    if (url.pathname === '/api/github/sync' && req.method === 'POST') {
      await ws.syncAllRepos();
      return ok();
    }

    // --- Slack ---
    if (url.pathname === '/api/slack/connect' && req.method === 'POST') {
      const { botToken, appToken } = await body(req);
      const problem = await ws.connectSlack(botToken, appToken);
      return problem ? send(res, 400, { error: problem }) : ok();
    }
    if (url.pathname === '/api/slack/disconnect' && req.method === 'POST') {
      await ws.disconnectSlack();
      return ok();
    }
    const slack = ws?.slack;
    if (url.pathname === '/api/slack/sync' && req.method === 'POST') {
      if (!slack.team) await slack.start(); else { await slack.loadUsers(); await slack.sync(); }
      await ws.buildIndex();
      return ok();
    }
    if (url.pathname === '/api/slack/users') return send(res, 200, slack.listUsers());
    if (url.pathname === '/api/slack/cards' && req.method === 'GET') {
      return send(res, 200, slack.cards.filter(c => c.status !== 'passed').slice().reverse().map(publicCard));
    }
    if (url.pathname === '/api/slack/budget') {
      const to = url.searchParams.get('to') || '';
      if (!slack.users.has(to)) return send(res, 400, { error: 'Pick someone from your Slack workspace.' });
      return send(res, 200, slack.budget(to));
    }
    if (url.pathname === '/api/slack/stats') return send(res, 200, slack.stats());
    if (url.pathname === '/api/slack/cards' && req.method === 'POST') {
      const { question, draft, cites, to, force } = await body(req);
      if (!question?.trim()) return send(res, 400, { error: 'The card needs a question.' });
      const clean = (Array.isArray(cites) ? cites : []).map(c => ({
        title: String(c.title || '').slice(0, 120),
        url: /^https:\/\/([a-z0-9-]+\.)?(slack|github)\.com\//i.test(c.url || '') ? c.url : '',
      }));
      try {
        const result = await slack.sendCard({ question: question.trim().slice(0, 500), draft: String(draft || '').trim().slice(0, 3000), cites: clean, to, force: Boolean(force) });
        return send(res, 200, result);
      } catch (err) {
        return send(res, 400, { error: err?.data?.error ? `Slack would not send it (${err.data.error}).` : err.message });
      }
    }

    // --- asking and answers ---
    if (url.pathname === '/api/reindex' && req.method === 'POST') { await ws.buildIndex(); return ok(); }
    if (url.pathname === '/api/ask' && req.method === 'POST') {
      const { q, sources } = await body(req);
      if (!q || !String(q).trim()) return send(res, 400, { error: 'Write a question first.' });
      const allow = { folder: sources?.folder !== false, github: sources?.github !== false, slack: sources?.slack !== false };
      if (!ws.hasSources(allow)) return send(res, 400, { error: 'No source is connected. Add a folder, a GitHub repo, or Slack in Settings.' });
      return send(res, 200, await ws.answer(String(q).trim().slice(0, 500), allow));
    }
    if (url.pathname === '/api/known' && req.method === 'GET') return send(res, 200, (await ws.loadKnown()).slice().reverse());
    if (url.pathname === '/api/known' && req.method === 'POST') {
      const { question, answer, by, cites } = await body(req);
      if (!question?.trim() || !answer?.trim()) return send(res, 400, { error: 'Write the answer first.' });
      return send(res, 200, await ws.addKnown({ question, answer, by, cites }));
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });

    // Static files: only the page and its assets, never server code or .env.
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const target = path.resolve(ROOT, rel);
    if (!target.startsWith(ROOT + path.sep) || !PUBLIC.has(rel.split('/')[0]) || !existsSync(target)) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(target)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(await readFile(target));
  } catch (err) {
    console.error(err);
    const message = err instanceof Anthropic.AuthenticationError ? 'The Anthropic API key was rejected.'
      : err instanceof Anthropic.RateLimitError ? 'Claude is rate limited. Try again in a moment.'
      : err instanceof Anthropic.APIError && /usage limits/i.test(err.error?.error?.message || '') ? `Your Anthropic account hit its spending limit. ${(err.error.error.message.match(/You will regain access.*$/) || ['Raise it in the Anthropic Console under Limits.'])[0]}`
      : err instanceof Anthropic.APIError ? `Claude returned an error (${err.status ?? 'network'})${err.error?.error?.message ? `: ${err.error.error.message}` : '.'}`
      : err.message || 'Something went wrong.';
    send(res, 500, { error: message });
  }
});

// The owner's workspace starts right away, so its Slack and repos are ready.
if (AUTH !== 'supabase' || ownerId) await workspaceFor(AUTH === 'supabase' ? ownerId : 'owner');

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Index is probably already running in another terminal. Stop it with Ctrl+C there, or run: PORT=8740 npm start`);
    process.exit(1);
  }
  throw err;
});
server.listen(PORT, HOST, () => {
  console.log(HOSTED ? `Index (hosted) listening on ${HOST}:${PORT}` : `Index on http://localhost:${PORT}`);
  console.log(AUTH === 'supabase' ? `Accounts: Supabase${ownerId ? '' : ' (the first account to sign up becomes the owner)'}` : AUTH === 'password' ? 'Sign-in: shared password' : 'Sign-in: none (this machine only)');
  if (HOSTED && AUTH === 'open') console.warn('WARNING: no sign-in is set up, so anyone with the link can use your data, API key, and Slack. Set SUPABASE_URL and SUPABASE_ANON_KEY, or INDEX_PASSWORD.');
  if (!hasKey()) console.log('No ANTHROPIC_API_KEY. Asks will return matching passages without a drafted answer.');
});
