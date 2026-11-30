// GitHub connector. Reads a repo's docs (markdown and other text files) plus recent issues
// and pull requests with their comments, and returns them as documents for the index.
//
// Auth: GITHUB_TOKEN in .env, a fine-grained personal access token with read-only
// "Contents", "Issues", "Pull requests" and "Metadata" access to the repos you add.
// Without a token, public repos still work, but GitHub allows only 60 requests an hour,
// so Index reads fewer files.

const API = 'https://api.github.com';
const DOC_EXT = /\.(md|markdown|mdx|txt|rst|adoc|org)$/i;
const DOC_DIRS = /^(docs?|rfcs?|adr|adrs|design|specs?|proposals?)\//i;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.github\/ISSUE_TEMPLATE)\//i;
const MAX_FILE_BYTES = 200_000;

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseRepo(input) {
  let s = String(input || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const m = s.match(/github\.com[/:]([^/]+\/[^/?#]+)/i);
  if (m) s = m[1];
  return REPO_RE.test(s) ? s : null;
}

export class GitHubError extends Error {}

async function gh(path, token, { raw = false } = {}) {
  const res = await fetch(API + path, {
    headers: {
      'accept': raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'index-prototype',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (res.status === 401) throw new GitHubError('GitHub rejected the token in GITHUB_TOKEN.');
  if (res.status === 403 || res.status === 429) {
    const left = res.headers.get('x-ratelimit-remaining');
    if (left === '0') {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const mins = Math.max(1, Math.round((reset - Date.now()) / 60000));
      throw new GitHubError(`GitHub's rate limit is used up. Try again in about ${mins} min${token ? '' : ', or add GITHUB_TOKEN to .env'}.`);
    }
    throw new GitHubError('GitHub refused the request. Check the token can read this repo.');
  }
  if (res.status === 404) throw new GitHubError(token ? 'Repo not found, or the token cannot read it.' : 'Repo not found. Private repos need GITHUB_TOKEN in .env.');
  if (!res.ok) throw new GitHubError(`GitHub returned an error (${res.status}).`);
  return raw ? res.text() : res.json();
}

async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx]); } catch (err) { if (err instanceof GitHubError && /rate limit|token/.test(err.message)) throw err; out[idx] = null; }
    }
  }));
  return out;
}

export async function syncRepo(repo, token) {
  const meta = await gh(`/repos/${repo}`, token);
  const branch = meta.default_branch;
  const base = meta.html_url;
  const maxFiles = token ? 300 : 20;
  const maxIssues = token ? 100 : 30;

  // Docs: README and text files, docs folders first.
  const tree = await gh(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, token);
  const files = (tree.tree || [])
    .filter(t => t.type === 'blob' && DOC_EXT.test(t.path) && !SKIP.test(t.path) && (t.size || 0) <= MAX_FILE_BYTES)
    .sort((a, b) => rank(a.path) - rank(b.path))
    .slice(0, maxFiles);
  const contents = await pool(files, 8, f => gh(`/repos/${repo}/contents/${f.path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch)}`, token, { raw: true }));
  const docs = [];
  files.forEach((f, i) => {
    const text = contents[i];
    if (!text || !text.trim()) return;
    const heading = text.match(/^#\s+(.+)$/m);
    docs.push({
      kind: 'file', rel: f.path, title: heading ? heading[1].trim().slice(0, 120) : f.path.split('/').pop(),
      text, mtime: meta.pushed_at, owner: '', url: `${base}/blob/${branch}/${f.path}`,
    });
  });

  // Issues and pull requests (the issues endpoint returns both), with recent comments.
  const issues = await gh(`/repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=${maxIssues}`, token);
  const comments = await gh(`/repos/${repo}/issues/comments?sort=updated&direction=desc&per_page=100`, token);
  const byIssue = new Map();
  for (const c of comments) {
    const n = Number(String(c.issue_url).split('/').pop());
    if (!byIssue.has(n)) byIssue.set(n, []);
    byIssue.get(n).push(c);
  }
  let issueCount = 0;
  for (const it of issues) {
    const isPR = Boolean(it.pull_request);
    const thread = (byIssue.get(it.number) || []).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const state = isPR && it.pull_request.merged_at ? 'merged' : it.state;
    const text = [
      `${isPR ? 'Pull request' : 'Issue'} #${it.number}: ${it.title} (${state}, opened by ${it.user?.login || 'unknown'} on ${it.created_at.slice(0, 10)})`,
      it.body || '',
      ...thread.map(c => `${c.user?.login || 'someone'} (${c.created_at.slice(0, 10)}): ${c.body || ''}`),
    ].join('\n\n');
    docs.push({
      kind: isPR ? 'pr' : 'issue', rel: `${isPR ? 'PR' : 'Issue'} #${it.number}`, title: it.title.slice(0, 120),
      text, mtime: it.updated_at, owner: it.user?.login || '', url: it.html_url,
    });
    issueCount++;
  }

  return {
    docs,
    info: { name: repo, url: base, branch, files: docs.length - issueCount, issues: issueCount, private: meta.private, syncedAt: new Date().toISOString(), limited: !token },
  };
}

function rank(p) {
  if (/^readme\./i.test(p)) return 0;
  if (DOC_DIRS.test(p)) return 1;
  if (!p.includes('/')) return 2;
  return 3 + p.split('/').length;
}
