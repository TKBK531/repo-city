// Folder hierarchy + two city layouts (squarified treemap, A–Z rows).

export function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : (name.toLowerCase() || 'other');
}

export const isTest = (p) =>
  /(^|\/)(tests?|__tests__|specs?|e2e|cypress)(\/|$)|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+$|_test\.[a-z]+$/i.test(p);

export function buildHierarchy(entries, name) {
  const root = { name, path: '', dir: true, children: new Map(), size: 0 };
  for (const e of entries) {
    if (e.type !== 'blob') continue;
    const parts = e.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (!node.children.has(key)) {
        node.children.set(key, { name: key, path: parts.slice(0, i + 1).join('/'), dir: true, children: new Map(), size: 0 });
      }
      node = node.children.get(key);
    }
    const fname = parts[parts.length - 1];
    node.children.set(fname, { name: fname, path: e.path, dir: false, size: e.size || 0, ext: extOf(fname) });
  }
  finalize(root);
  return root;
}

// Compress huge files so one giant file doesn't swallow its whole folder.
const weight = (size) => Math.pow(Math.max(size, 300), 0.6);

function finalize(node) {
  if (!node.dir) { node.value = weight(node.size); node.count = 1; return node; }
  node.kids = [...node.children.values()];
  node.value = 0; node.size = 0; node.count = 0;
  for (const k of node.kids) {
    finalize(k);
    node.value += k.value; node.size += k.size; node.count += k.count;
  }
  node.kids.sort((a, b) => b.value - a.value);
  return node;
}

export function collectFiles(node, out = []) {
  if (!node.dir) out.push(node);
  else for (const k of node.kids) collectFiles(k, out);
  return out;
}

/* ---- squarified treemap ---- */

function worst(row, sum, side) {
  let w = 0;
  for (const r of row) {
    const a = (side * side * r.area) / (sum * sum);
    w = Math.max(w, a, 1 / a);
  }
  return w;
}

function squarify(items, x, y, w, h) {
  const rest = items.slice();
  while (rest.length) {
    const side = Math.min(w, h);
    const row = [];
    let rowArea = 0, best = Infinity;
    while (rest.length) {
      const it = rest[0];
      const nArea = rowArea + it.area;
      const wr = worst([...row, it], nArea, side);
      if (row.length && wr > best) break;
      row.push(it); rowArea = nArea; best = wr; rest.shift();
    }
    const thick = rowArea / side;
    if (w >= h) {
      let cy = y;
      for (const it of row) { const ih = it.area / thick; it.rect = { x, y: cy, w: thick, h: ih }; cy += ih; }
      x += thick; w -= thick;
    } else {
      let cx = x;
      for (const it of row) { const iw = it.area / thick; it.rect = { x: cx, y, w: iw, h: thick }; cx += iw; }
      y += thick; h -= thick;
    }
  }
}

/* ---- A–Z rows: folders first, alphabetical, wrapped like text ---- */

function orderedRects(kids, inner, total) {
  const sorted = [...kids].sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  const cols = Math.max(1, Math.round(Math.sqrt(sorted.length * inner.w / inner.h)));
  let y = inner.y;
  for (let i = 0; i < sorted.length; i += cols) {
    const row = sorted.slice(i, i + cols);
    const rs = row.reduce((s, k) => s + k.value, 0) || 1;
    const rh = (rs / total) * inner.h;
    let x = inner.x;
    for (const k of row) {
      const kw = (k.value / rs) * inner.w;
      k.rect = { x, y, w: kw, h: rh };
      x += kw;
    }
    y += rh;
  }
}

/* ---- public ---- */

export function layoutTree(root, size, mode) {
  const out = { dirs: [], files: [] };
  (function go(node, rect, depth) {
    node.rect = rect; node.depth = depth;
    if (!node.dir) { out.files.push(node); return; }
    out.dirs.push(node);
    const pad = Math.min(rect.w, rect.h) * 0.03 + 0.25;
    node.pad = pad;
    const inner = { x: rect.x + pad, y: rect.y + pad, w: rect.w - 2 * pad, h: rect.h - 2 * pad };
    if (inner.w <= 0.2 || inner.h <= 0.2 || !node.kids.length) return;
    const total = node.value || 1;
    if (mode === 'ordered') {
      orderedRects(node.kids, inner, total);
    } else {
      const area = inner.w * inner.h;
      const items = node.kids.map((k) => ({ node: k, area: Math.max((k.value / total) * area, 1e-6) }));
      squarify(items, inner.x, inner.y, inner.w, inner.h);
      for (const it of items) it.node.rect = it.rect;
    }
    for (const k of node.kids) { k.parent = node; go(k, k.rect, depth + 1); }
  })(root, { x: 0, y: 0, w: size, h: size }, 0);
  return out;
}
