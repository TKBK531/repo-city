// GitHub access: repo tree, commit history, import graph. All client-side.

export function parseRepo(input) {
  const s = input.trim().replace(/\.git$/i, '');
  let m = s.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\/tree\/([^/\s?#]+))?(?:[/?#].*)?$/i);
  if (!m) m = s.match(/^([\w.-]+)\/([\w.-]+?)(?:@(\S+))?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], ref: m[3] || null };
}

export async function gh(path, token) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (res.status === 404) throw new Error('Repo not found (or it is private — add a token).');
  if (res.status === 403 || res.status === 429) {
    throw new Error('GitHub rate limit hit (60 requests/hour without a token). Add a token or wait a bit.');
  }
  if (!res.ok) throw new Error(`GitHub API error ${res.status}`);
  return res.json();
}

export async function rateRemaining(token) {
  const r = await gh('/rate_limit', token);
  return r.resources.core.remaining;
}

export async function loadRepo({ owner, repo, ref }, token, onStep) {
  let info = null;
  if (!ref) {
    info = await gh(`/repos/${owner}/${repo}`, token);
    ref = info.default_branch;
  }
  if (onStep) onStep('tree');
  const tree = await gh(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, token);
  return { owner, repo, ref, info, tree: tree.tree, truncated: !!tree.truncated };
}

/* ---------- Commit history ---------- */

// Reads up to n recent commits (1 list call + 1 detail call per commit). Returns oldest-first.
export async function loadHistory(meta, token, n, onProgress) {
  const { owner, repo, ref } = meta;
  const per = Math.min(n, 100);
  const list = [];
  for (let page = 1; list.length < n; page++) {
    const batch = await gh(`/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(ref)}&per_page=${per}&page=${page}`, token);
    list.push(...batch);
    if (batch.length < per) break;
  }
  list.length = Math.min(list.length, n);

  const out = new Array(list.length);
  let next = 0, done = 0, partial = false;
  async function worker() {
    while (!partial) {
      const i = next++;
      if (i >= list.length) return;
      try {
        const d = await gh(`/repos/${owner}/${repo}/commits/${list[i].sha}`, token);
        out[i] = {
          sha: list[i].sha,
          date: d.commit.author.date,
          author: (d.author && d.author.login) || d.commit.author.name || 'unknown',
          msg: (d.commit.message || '').split('\n')[0],
          files: (d.files || []).map((f) => ({ path: f.filename, status: f.status })),
        };
        onProgress && onProgress(++done, list.length);
      } catch (e) { partial = true; return; }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { commits: out.filter(Boolean).reverse(), partial };
}

// Per-file churn / last-touched / main author / when it first appeared inside the window.
export function summarizeHistory(commits) {
  const perFile = new Map();
  const appear = new Map();
  commits.forEach((c, i) => {
    const t = Date.parse(c.date);
    for (const f of c.files) {
      let e = perFile.get(f.path);
      if (!e) { e = { churn: 0, last: 0, authors: new Map() }; perFile.set(f.path, e); }
      e.churn++;
      if (t > e.last) e.last = t;
      e.authors.set(c.author, (e.authors.get(c.author) || 0) + 1);
      if ((f.status === 'added' || f.status === 'renamed') && !appear.has(f.path)) appear.set(f.path, i);
    }
  });
  for (const e of perFile.values()) {
    let best = null, n = 0;
    for (const [a, k] of e.authors) if (k > n) { best = a; n = k; }
    e.author = best;
  }
  const dates = commits.map((c) => Date.parse(c.date));
  return { commits, perFile, appear, first: Math.min(...dates), lastDate: Math.max(...dates) };
}

/* ---------- Import graph (JS/TS/Python), read from raw.githubusercontent.com ---------- */

const JS_EXT = ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'];
const JS_TRY = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '/index.js', '/index.ts', '/index.tsx', '/index.jsx'];

function norm(parts) {
  const out = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') out.pop(); else out.push(p);
  }
  return out.join('/');
}
const dirOf = (p) => p.split('/').slice(0, -1);

export async function loadImports(meta, files, onProgress) {
  const paths = new Set(files.map((f) => f.path));
  const pyIndex = new Map(); // dotted-suffix -> path
  for (const p of paths) {
    if (!p.endsWith('.py')) continue;
    const mod = p.replace(/\/__init__\.py$/, '').replace(/\.py$/, '').split('/');
    for (let i = 0; i < mod.length; i++) {
      const key = mod.slice(i).join('.');
      if (!pyIndex.has(key)) pyIndex.set(key, p);
    }
  }
  const src = files
    .filter((f) => (JS_EXT.includes(f.ext) || f.ext === 'py') && f.size > 0 && f.size < 200000)
    .sort((a, b) => b.size - a.size)
    .slice(0, 250);

  const edges = [];
  const seen = new Set();
  const add = (from, to) => {
    if (!to || to === from || !paths.has(to)) return;
    const k = from + '\0' + to;
    if (seen.has(k)) return;
    seen.add(k); edges.push({ from, to });
  };

  function jsEdges(from, text) {
    const specs = new Set();
    for (const re of [
      /(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]/g,
      /import\s*['"]([^'"]+)['"]/g,
      /import\(\s*['"]([^'"]+)['"]\s*\)/g,
      /require\(\s*['"]([^'"]+)['"]\s*\)/g,
    ]) for (const m of text.matchAll(re)) specs.add(m[1]);
    for (const s of specs) {
      if (!s.startsWith('.')) continue;
      const base = norm([...dirOf(from), ...s.split('/')]);
      for (const ext of JS_TRY) { if (paths.has(base + ext)) { add(from, base + ext); break; } }
    }
  }

  function pyEdges(from, text) {
    const resolveRel = (dots, mod) => {
      const up = dirOf(from).slice(0, dirOf(from).length - (dots - 1));
      const base = norm([...up, ...(mod ? mod.split('.') : [])]);
      return [base + '.py', base + '/__init__.py'].find((p) => paths.has(p));
    };
    for (const m of text.matchAll(/^[ \t]*from\s+(\.*)([\w.]*)\s+import\s+([\w, *()]+)/gm)) {
      const dots = m[1].length, mod = m[2];
      if (dots) {
        const hit = resolveRel(dots, mod);
        if (hit) add(from, hit);
        for (const name of m[3].replace(/[()]/g, '').split(',').map((s) => s.trim()).filter(Boolean)) {
          const sub = resolveRel(dots, mod ? `${mod}.${name}` : name);
          if (sub) add(from, sub);
        }
      } else if (pyIndex.has(mod)) add(from, pyIndex.get(mod));
    }
    for (const m of text.matchAll(/^[ \t]*import\s+([\w., ]+)/gm)) {
      for (const mod of m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (pyIndex.has(mod)) add(from, pyIndex.get(mod));
      }
    }
  }

  let next = 0, done = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= src.length) return;
      const f = src[i];
      try {
        const url = `https://raw.githubusercontent.com/${meta.owner}/${meta.repo}/${encodeURIComponent(meta.ref)}/${f.path.split('/').map(encodeURIComponent).join('/')}`;
        const res = await fetch(url);
        if (res.ok) {
          const text = await res.text();
          if (f.ext === 'py') pyEdges(f.path, text); else jsEdges(f.path, text);
        }
      } catch { /* skip file */ }
      onProgress && onProgress(++done, src.length);
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  return { edges: edges.slice(0, 800), scanned: src.length };
}
