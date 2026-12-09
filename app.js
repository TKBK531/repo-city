import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import { parseRepo, loadRepo, loadHistory, summarizeHistory, loadImports, rateRemaining } from './gh.js';
import { buildHierarchy, layoutTree, collectFiles, isTest } from './layout.js';

const $ = (id) => document.getElementById(id);
const CITY = 200;        // city side length (world units)
const GAP = 70;          // space between side-by-side cities
const PLATE_H = 0.25;
const SLAB = 0.06;       // sidewalk slab under each building
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

/* ---------- tiny helpers ---------- */

// DOM builder. Never uses innerHTML, because repo/file names are untrusted text.
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e[k] = v;
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const fmtDate = (t) => new Date(t).toISOString().slice(0, 10);
function setStatus(msg, err = false) { const s = $('status'); s.textContent = msg; s.classList.toggle('err', err); }
const setNote = (id, msg) => { $(id).textContent = msg; };

/* ---------- state ---------- */

const S = {
  color: 'type', height: 'size', layout: 'treemap', night: false, traffic: false, showLines: true,
  f: { lock: false, media: false, vendor: false, tests: false, lang: 'all' },
  timelapse: false, tlCount: 40,   // auto time-lapse after building (opt-in, with warning)
};
let cities = [];            // 1 or 2 city objects
const tl = { active: false, k: 0, touched: new Set(), timer: null };

/* ---------- colors ---------- */

const KNOWN = {
  js: '#f1e05a', mjs: '#f1e05a', cjs: '#f1e05a', jsx: '#f1e05a', ts: '#3178c6', tsx: '#3178c6', py: '#3572A5', rb: '#cc342d',
  go: '#00ADD8', rs: '#dea584', java: '#b07219', kt: '#A97BFF', swift: '#F05138', c: '#8a8a8a', h: '#a0a0a0',
  cpp: '#f34b7d', cs: '#178600', php: '#4F5D95', html: '#e34c26', css: '#8e5bd6', scss: '#c6538c', json: '#6b8e6b',
  md: '#4fa3a5', yml: '#cb171e', yaml: '#cb171e', sh: '#89e051', lock: '#555b6e', svg: '#ffb13b', png: '#d17aff',
  jpg: '#d17aff', gif: '#d17aff', txt: '#9aa3c0',
};
const CODE = new Set(['js','mjs','cjs','jsx','ts','tsx','py','rb','go','rs','java','kt','swift','c','h','cpp','cc','hpp','cs','php','scala','lua','sh','dart','vue','svelte']);
function hashHue(str) { let x = 0; for (let i = 0; i < str.length; i++) x = (x * 31 + str.charCodeAt(i)) >>> 0; return (x % 360) / 360; }
const hashColor = (s, sat = 0.55, l = 0.58) => new THREE.Color().setHSL(hashHue(s), sat, l);
const colorFor = (ext) => (KNOWN[ext] ? new THREE.Color(KNOWN[ext]) : hashColor(ext));
const C = (hex) => new THREE.Color(hex);

/* ---------- renderer / scene ---------- */

const container = $('scene');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x000000, 260, 760);
const camera = new THREE.PerspectiveCamera(50, 1, 0.3, 2500);
camera.position.set(150, 130, 190);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;

const hemi = new THREE.HemisphereLight(0xffffff, 0x20243a, 1);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0004;
scene.add(sun, sun.target);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), new THREE.MeshStandardMaterial({ roughness: 1 }));
ground.rotation.x = -Math.PI / 2; ground.position.y = -0.05; ground.receiveShadow = true;
scene.add(ground);

const boxGeo = new THREE.BoxGeometry(1, 1, 1);
const pMat = new THREE.MeshStandardMaterial({ roughness: 0.95 });
const bMat = new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.1 });
const slabMat = new THREE.MeshStandardMaterial({ roughness: 0.9 });
const nightU = { value: 0 };   // 0 = day, 1 = night (blended smoothly)
// Procedural lit windows (world-space grid, side faces only), switched by the night uniform.
bMat.onBeforeCompile = (sh) => {
  sh.uniforms.uNight = nightU;
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vWP; varying float vSide;')
    .replace('#include <project_vertex>', `#include <project_vertex>
      vec4 wp4 = vec4(transformed, 1.0);
      #ifdef USE_INSTANCING
      wp4 = instanceMatrix * wp4;
      #endif
      wp4 = modelMatrix * wp4; vWP = wp4.xyz; vSide = 1.0 - abs(objectNormal.y);`);
  sh.fragmentShader = sh.fragmentShader
    .replace('#include <common>', `#include <common>
      uniform float uNight; varying vec3 vWP; varying float vSide;
      float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`)
    .replace('#include <color_fragment>', `#include <color_fragment>
      float winM = 0.0, winOn = 0.0;
      if (vSide > 0.5) {   // glass panes on the walls, dark by day
        vec2 g = vec2(vWP.x + vWP.z, vWP.y) * vec2(1.1, 0.9);
        vec2 id = floor(g); vec2 f = fract(g);
        winOn = step(0.55, h21(id));
        winM = step(0.2, f.x) * step(f.x, 0.8) * step(0.25, f.y) * step(f.y, 0.75);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.4 + vec3(0.015, 0.03, 0.06), winM * 0.85);
      }`)
    .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
      totalEmissiveRadiance += vec3(1.0, 0.82, 0.45) * winOn * winM * uNight * 0.9;`);
};
bMat.customProgramCacheKey = () => 'repocity-windows';

const THEME = {
  day:   { bg: C(0x8fb6ea), ground: C(0x2b3658), sky: C(0xdbe8ff), gnd: C(0x3a4468), hi: 1.0, sunC: C(0xffffff), si: 1.6 },
  night: { bg: C(0x060a1a), ground: C(0x0e1530), sky: C(0x8fa0d8), gnd: C(0x232a52), hi: 1.0, sunC: C(0xa8bcff), si: 0.75 },
};
let themeT = 0;   // 0 = day … 1 = night
function mixTheme(t) {
  const a = THEME.day, b = THEME.night, e = t * t * (3 - 2 * t);
  if (!scene.background) scene.background = new THREE.Color();
  scene.background.copy(a.bg).lerp(b.bg, e); scene.fog.color.copy(scene.background);
  ground.material.color.copy(a.ground).lerp(b.ground, e);
  hemi.color.copy(a.sky).lerp(b.sky, e); hemi.groundColor.copy(a.gnd).lerp(b.gnd, e);
  hemi.intensity = a.hi + (b.hi - a.hi) * e;
  sun.color.copy(a.sunC).lerp(b.sunC, e); sun.intensity = a.si + (b.si - a.si) * e;
  nightU.value = e;   // windows fade on/off with the same curve
}
function applyTheme(instant = false) { if (instant) { themeT = S.night ? 1 : 0; mixTheme(themeT); } }
function stepTheme(dt) {   // glide toward the chosen theme over ~1.6 s
  const target = S.night ? 1 : 0;
  if (themeT === target) return;
  const d = dt / 1.6;
  themeT = themeT < target ? Math.min(themeT + d, target) : Math.max(themeT - d, target);
  mixTheme(themeT);
}

function updateSun() {
  const cx = ((cities.length - 1) * (CITY + GAP)) / 2;
  const ext = cities.length > 1 ? 280 : 160;
  sun.position.set(cx - 120, 220, 90);
  sun.target.position.set(cx, 0, 0);
  Object.assign(sun.shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 10, far: 800 });
  sun.shadow.camera.updateProjectionMatrix();
}

/* ---------- filters ---------- */

const RE_LOCK = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum|uv\.lock)$|\.lock$/;
const RE_MEDIA = /\.(png|jpe?g|gif|svg|ico|webp|bmp|mp4|mov|mp3|wav|ogg|woff2?|ttf|eot|otf|pdf|zip|gz|tar|jar)$/i;
const RE_VENDOR = /(^|\/)(node_modules|vendor|vendors|third_party|dist|build|\.git|bower_components|__pycache__|\.venv|coverage)\//;
const extOfPath = (p) => { const n = p.slice(p.lastIndexOf('/') + 1); const i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1).toLowerCase() : n.toLowerCase(); };
function passes(e) {
  const f = S.f, p = e.path;
  if (f.lock && RE_LOCK.test(p)) return false;
  if (f.media && RE_MEDIA.test(p)) return false;
  if (f.vendor && RE_VENDOR.test(p)) return false;
  if (f.tests && isTest(p)) return false;
  if (f.lang !== 'all' && extOfPath(p) !== f.lang) return false;
  return true;
}

/* ---------- cities ---------- */

function makeCity(meta, offsetX) {
  return { meta, entries: meta.tree.filter((e) => e.type === 'blob'), offsetX, group: null, files: [], dirs: [], root: null,
           plates: null, buildings: null, colArr: [], history: null, imports: null, lines: null, cars: null, carMesh: null, pathSize: new Map() };
}

function disposeCityMesh(city) {
  if (!city.group) return;
  scene.remove(city.group);
  city.group.traverse((o) => {
    if (o.isInstancedMesh) o.dispose();
    if (o.isSprite) { o.material.map.dispose(); o.material.dispose(); }
    if (o.isLineSegments) { o.geometry.dispose(); o.material.dispose(); }
    if (o.userData.ownMat) o.material.dispose();
  });
  city.group = city.plates = city.buildings = city.lines = city.carMesh = null;
  city.cars = null; hovered = null;
}

function heightOf(f) {
  const h = S.height === 'churn' ? 0.6 + Math.sqrt(f.churn || 0) * 5 : 0.6 + Math.log2(f.size + 1) * 0.85 * (f.size > 0 ? 1 : 0.2);
  // Slenderness limit: a tall tower needs a wide base. Past the limit extra height is compressed (order is kept).
  const cap = 6 * Math.min(f.w, f.d) + 2;
  return h <= cap ? h : cap + (h - cap) * 0.25;
}
const isVisible = (city, f) => !(tl.active && city === cities[0] && city.history && (f.appear ?? -1) >= tl.k);

function makeLabel(text, width) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 128;
  const g = c.getContext('2d');
  g.font = 'bold 64px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 10; g.strokeStyle = 'rgba(8,10,25,.9)'; g.strokeText(text, 256, 64);
  g.fillStyle = '#fff'; g.fillText(text, 256, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  const w = clamp(width * 0.6, 8, 34);
  sp.scale.set(w, w / 4, 1);
  return sp;
}

function decorate(city) {
  const H = city.history;
  for (const f of city.files) {
    const e = H && H.perFile.get(f.path);
    f.churn = e ? e.churn : 0; f.last = e ? e.last : 0; f.author = e ? e.author : null;
    f.appear = H && H.appear.has(f.path) ? H.appear.get(f.path) : -1;
  }
}

function buildCityMesh(city, quick = false) {
  disposeCityMesh(city);
  const entries = city.entries.filter(passes);
  const root = buildHierarchy(entries, city.meta.repo);
  const out = layoutTree(root, CITY, S.layout);
  city.root = root; city.dirs = out.dirs; city.files = out.files;
  city.pathSize = new Map(out.files.map((f) => [f.path, f.size]));
  const g = new THREE.Group();
  g.position.x = city.offsetX;
  city.group = g;
  const off = CITY / 2;
  const m4 = new THREE.Matrix4(), p = new THREE.Vector3(), s = new THREE.Vector3(), q = new THREE.Quaternion();

  const plates = new THREE.InstancedMesh(boxGeo, pMat, out.dirs.length);
  plates.receiveShadow = true; plates.frustumCulled = false;
  out.dirs.forEach((d, i) => {   // asphalt, a touch lighter per nesting level so districts read as raised blocks
    plates.setColorAt(i, new THREE.Color().setHSL(0.62, 0.12, 0.085 + Math.min(d.depth, 6) * 0.018));
  });
  city.plates = plates;

  // Every file gets a lot: the gap between lots is the road, a sidewalk slab fills the lot, the building stands on it.
  const b = new THREE.InstancedMesh(boxGeo, bMat, Math.max(out.files.length, 1));
  b.count = out.files.length;
  b.castShadow = b.receiveShadow = true; b.frustumCulled = false;
  const slabs = new THREE.InstancedMesh(boxGeo, slabMat, Math.max(out.files.length, 1));
  slabs.count = out.files.length; slabs.receiveShadow = true; slabs.frustumCulled = false;
  const MAX_ASPECT = 1.6;
  out.files.forEach((f, i) => {
    const r = f.rect;
    const road = clamp(Math.min(r.w, r.h) * 0.15, 0.12, 1.1);            // half the road width
    f.sw = Math.max(r.w - 2 * road, 0.05); f.sd = Math.max(r.h - 2 * road, 0.05);
    const curb = clamp(Math.min(f.sw, f.sd) * 0.1, 0.04, 0.35);          // sidewalk between slab edge and wall
    f.w = Math.max(f.sw - 2 * curb, 0.05); f.d = Math.max(f.sd - 2 * curb, 0.05);
    // No needles or planks: keep the footprint close to square, centered in its lot.
    if (f.w > f.d * MAX_ASPECT) f.w = f.d * MAX_ASPECT; else if (f.d > f.w * MAX_ASPECT) f.d = f.w * MAX_ASPECT;
    f.cx = r.x + r.w / 2 - off; f.cz = r.y + r.h / 2 - off;
    f.base = f.depth * PLATE_H + SLAB;
    slabs.setColorAt(i, new THREE.Color().setHSL(0.62, 0.08, 0.30 + ((i * 7) % 5) * 0.012));
  });
  city.buildings = b; city.slabs = slabs;
  // Wide enough buildings get a stepped crown (rooftop block) so skylines are not plain boxes.
  const crownFiles = out.files.filter((f) => Math.min(f.w, f.d) > 0.7);
  const crowns = new THREE.InstancedMesh(boxGeo, bMat, Math.max(crownFiles.length, 1));
  crowns.count = crownFiles.length; crowns.castShadow = crowns.receiveShadow = true; crowns.frustumCulled = false;
  crownFiles.forEach((f, k) => { f.crownIdx = k; });
  city.crowns = crowns;
  city.roadLines = buildRoadLines(out.dirs, off);
  g.add(plates, slabs, b, crowns);
  if (city.roadLines) g.add(city.roadLines);
  decorate(city);

  // Construction schedule: districts spread out from the center, then buildings rise (nearest first).
  const now = performance.now(), sc = quick ? 0.35 : 1, ds = quick ? 0.5 : 1;
  const rad = (r) => Math.hypot(r.x + r.w / 2 - off, r.y + r.h / 2 - off) / (CITY * 0.7);
  let maxEnd = 0;
  for (const d of out.dirs) {
    d.delay = (d.depth * 0.22 + rad(d.rect) * 0.5) * sc * 1000; d.dur = 450 * ds;
    maxEnd = Math.max(maxEnd, d.delay + d.dur);
  }
  for (const f of out.files) {
    f.delay = (0.5 + f.depth * 0.15 + rad(f.rect) * 1.2 + Math.random() * 0.35) * sc * 1000; f.dur = 750 * ds;
    f.t0 = now + f.delay; f.wasVis = true;
    maxEnd = Math.max(maxEnd, f.delay + f.dur);
  }
  city.quick = quick; city.bornAt = now; city.buildEnd = city.animUntil = now + maxEnd + 100;

  city.labels = [];
  for (const d of out.dirs) {   // district labels (fade in once the streets exist)
    if (d.depth < 1 || d.depth > 2 || Math.min(d.rect.w, d.rect.h) < 14) continue;
    const sp = makeLabel(d.name, d.rect.w);
    sp.position.set(d.rect.x + d.rect.w / 2 - off, d.depth * PLATE_H + 1.2, d.rect.y + d.rect.h / 2 - off);
    sp.renderOrder = 10;
    sp.material.opacity = 0;
    city.labels.push(sp);
    g.add(sp);
  }
  scene.add(g);
  writePlates(city, now); writeMatrices(city, now); recolor(city); setupCars(city); drawLines(city);
}

// Dashed center lines on the roads between lots / districts. Each shared edge is drawn once (by the
// lot on its left or top), and edges on a district's own border are skipped.
function buildRoadLines(dirs, off) {
  const pos = [];
  let segs = 0;
  const dash = (x1, z1, x2, z2, y) => {
    const L = Math.hypot(x2 - x1, z2 - z1);
    if (L < 2.5) return;
    for (let t = 0; t + 0.9 <= L && segs < 9000; t += 1.6, segs++) {
      const a = t / L, b = (t + 0.9) / L;
      pos.push(x1 + (x2 - x1) * a, y, z1 + (z2 - z1) * a, x1 + (x2 - x1) * b, y, z1 + (z2 - z1) * b);
    }
  };
  for (const d of dirs) {
    if (!d.kids || !d.kids.length) continue;
    const r = d.rect, ix2 = r.x + r.w - d.pad, iy2 = r.y + r.h - d.pad;
    for (const k of d.kids) {
      const kr = k.rect;
      if (!kr) continue;
      const y = d.depth * PLATE_H + PLATE_H + (k.dir ? PLATE_H : 0) + 0.02;
      const right = kr.x + kr.w, bottom = kr.y + kr.h;
      if (Math.abs(right - ix2) > 0.01) dash(right - off, kr.y - off, right - off, bottom - off, y);
      if (Math.abs(bottom - iy2) > 0.01) dash(kr.x - off, bottom - off, right - off, bottom - off, y);
    }
  }
  if (!pos.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: 0xe8d9a0, transparent: true, opacity: 0 }));
  lines.frustumCulled = false;
  return lines;
}

const easeBack = (t) => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const c1 = 1.1, c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
};

function writePlates(city, now) {
  const P = city.plates;
  if (!P) return;
  const off = CITY / 2;
  city.dirs.forEach((d, i) => {
    const r = d.rect;
    let g = clamp((now - city.bornAt - d.delay) / d.dur, 0, 1);
    g = g * g * (3 - 2 * g);
    const th = Math.max(PLATE_H * g, 0.0001);
    _p.set(r.x + r.w / 2 - off, d.depth * PLATE_H + th / 2, r.y + r.h / 2 - off);
    _s.set(r.w, th, r.h);
    P.setMatrixAt(i, _m.compose(_p, _q, _s));
  });
  P.instanceMatrix.needsUpdate = true;

  // sidewalk slabs ride on top of their parent district's (growing) plate
  const SL = city.slabs;
  city.files.forEach((f, i) => {
    const par = f.parent;
    let g = clamp((now - city.bornAt - par.delay) / par.dur, 0, 1);
    g = g * g * (3 - 2 * g);
    const th = Math.max(PLATE_H * g, 0.0001), sl = Math.max(SLAB * g, 0.0001);
    _p.set(f.cx, par.depth * PLATE_H + th + sl / 2, f.cz);
    _s.set(f.sw, sl, f.sd);
    SL.setMatrixAt(i, _m.compose(_p, _q, _s));
  });
  SL.instanceMatrix.needsUpdate = true;
}

function animateCities(now) {
  let build = null;
  for (const c of cities) {
    if (!c.animUntil || !c.plates) continue;
    const done = now >= c.animUntil;
    writePlates(c, now); writeMatrices(c, now);
    const op = clamp((now - c.bornAt) / (c.quick ? 350 : 1000) - (c.quick ? 0.3 : 1), 0, 1);
    for (const s of c.labels) s.material.opacity = op;
    if (c.roadLines) c.roadLines.material.opacity = op * 0.6;
    if (!c.quick && now < c.buildEnd) build = Math.max(build ?? 0, clamp((now - c.bornAt) / (c.buildEnd - c.bornAt), 0, 1));
    if (done) { c.animUntil = 0; c.plates.boundingSphere = null; c.buildings.boundingSphere = null; drawLines(c); }
  }
  renderProgress(build);
}

function writeMatrices(city, now = performance.now()) {
  const b = city.buildings, cr = city.crowns;
  if (!b) return;
  const m4 = new THREE.Matrix4(), p = new THREE.Vector3(), s = new THREE.Vector3(), q = new THREE.Quaternion();
  city.files.forEach((f, i) => {
    f.h = heightOf(f);
    f.top = f.base + f.h;
    const vis = isVisible(city, f);
    if (vis && !f.wasVis) { f.t0 = now; city.animUntil = Math.max(city.animUntil || 0, now + f.dur + 80); }  // pop in
    f.wasVis = vis;
    const hh = vis ? Math.max(f.h * easeBack((now - f.t0) / f.dur), 0.0001) : 0.0001;
    const crown = f.crownIdx !== undefined && f.h > 4;   // tall, wide buildings step in at the top
    const bh = crown ? hh * 0.86 : hh;
    p.set(f.cx, f.base + bh / 2, f.cz);
    s.set(f.w, bh, f.d);
    b.setMatrixAt(i, m4.compose(p, q, s));
    if (f.crownIdx !== undefined) {
      if (crown) { const ch = hh * 0.14; p.set(f.cx, f.base + bh + ch / 2, f.cz); s.set(f.w * 0.62, ch, f.d * 0.62); }
      else { p.set(f.cx, f.base, f.cz); s.set(0.0001, 0.0001, 0.0001); }
      cr.setMatrixAt(f.crownIdx, m4.compose(p, q, s));
    }
  });
  b.instanceMatrix.needsUpdate = true;
  cr.instanceMatrix.needsUpdate = true;
  b.boundingSphere = null;
}

/* ---------- color modes ---------- */

function colorOfFile(city, f) {
  if (tl.active && city === cities[0] && tl.touched.has(f.path)) return C(0xffffff);
  switch (S.color) {
    case 'folder': return hashColor(f.path.includes('/') ? f.path.split('/')[0] : '(root)', 0.6, 0.6);
    case 'size': return C(0x4da3ff).lerp(C(0xff4d6d), clamp(Math.log10(f.size + 1) / 6, 0, 1));
    case 'test': return isTest(f.path) ? C(0x58d68d) : CODE.has(f.ext) ? C(0x5b8cff) : C(0x7a809c);
    case 'age': {
      const H = city.history;
      if (!H || !f.last) return C(0x3b3f55);
      const t = H.lastDate === H.first ? 1 : (f.last - H.first) / (H.lastDate - H.first);
      return C(0x9a6b3f).lerp(C(0x4dffb0), clamp(t, 0, 1));
    }
    case 'author': return f.author ? hashColor(f.author, 0.65, 0.6) : C(0x3b3f55);
    case 'diff': {
      const other = cities.length === 2 ? cities[city === cities[0] ? 1 : 0] : null;
      if (!other) return C(0x7a809c);
      const o = other.pathSize.get(f.path);
      if (o === undefined) return city === cities[0] ? C(0xff5a5f) : C(0x3ddc84);   // removed / added
      return o !== f.size ? C(0xffc247) : C(0x4a5275);                                // changed / same
    }
    default: return colorFor(f.ext);
  }
}

function recolor(city) {
  const b = city.buildings;
  if (!b) return;
  city.colArr = city.files.map((f, i) => {
    const c = colorOfFile(city, f);
    b.setColorAt(i, c);
    if (f.crownIdx !== undefined) city.crowns.setColorAt(f.crownIdx, c.clone().multiplyScalar(0.85));
    return c;
  });
  if (b.instanceColor) b.instanceColor.needsUpdate = true;
  if (city.crowns.instanceColor) city.crowns.instanceColor.needsUpdate = true;
  hovered = null;
}
const recolorAll = () => { cities.forEach(recolor); renderSide(); };

function legendRows() {
  const all = cities.flatMap((c) => c.files);
  const top = (keyFn, n, colorFn) => {
    const m = new Map();
    for (const f of all) { const k = keyFn(f); if (k == null) continue; const e = m.get(k) || { n: 0, size: 0 }; e.n++; e.size += f.size; m.set(k, e); }
    return [...m.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, n)
      .map(([k, v]) => ({ c: colorFn(k), t: `${k}`, s: `${v.n} · ${fmtBytes(v.size)}` }));
  };
  switch (S.color) {
    case 'folder': return top((f) => (f.path.includes('/') ? f.path.split('/')[0] : '(root)'), 10, (k) => hashColor(k, 0.6, 0.6));
    case 'size': return [{ c: C(0x4da3ff), t: 'small' }, { c: C(0xa56fb6), t: 'medium' }, { c: C(0xff4d6d), t: 'huge (~1 MB)' }];
    case 'test': return [{ c: C(0x58d68d), t: 'tests' }, { c: C(0x5b8cff), t: 'source code' }, { c: C(0x7a809c), t: 'docs / config / assets' }];
    case 'age': return [{ c: C(0x4dffb0), t: 'touched recently' }, { c: C(0x9a6b3f), t: 'touched long ago (in window)' }, { c: C(0x3b3f55), t: 'not touched in window / no history' }];
    case 'author': return top((f) => f.author, 9, (k) => hashColor(k, 0.65, 0.6)).concat([{ c: C(0x3b3f55), t: 'untouched / unknown' }]);
    case 'diff': return [{ c: C(0xff5a5f), t: 'only in left city' }, { c: C(0x3ddc84), t: 'only in right city' }, { c: C(0xffc247), t: 'size changed' }, { c: C(0x4a5275), t: 'identical size' }];
    default: return top((f) => f.ext, 11, (k) => colorFor(k));
  }
}

/* ---------- side panel ---------- */

function renderSide() {
  const side = $('side');
  if (!cities.length) { side.style.display = 'none'; return; }
  side.style.display = 'block';
  const kids = [];
  for (const c of cities) {
    const big = c.files.reduce((a, f) => (!a || f.size > a.size ? f : a), null);
    kids.push(
      h('h2', {}, `${c.meta.owner}/${c.meta.repo}`),
      h('div', { class: 'dim' }, `branch ${c.meta.ref}${c.meta.info ? ` · ★ ${c.meta.info.stargazers_count.toLocaleString()}` : ''}`),
      h('div', { class: 'dim' }, `${c.files.length.toLocaleString()} files · ${c.dirs.length.toLocaleString()} folders${c.meta.truncated ? ' · partial (huge repo)' : ''}`),
      big ? h('div', { class: 'dim' }, `Biggest: ${big.name} (${fmtBytes(big.size)})`) : null,
      c.history ? h('div', { class: 'dim' }, `History: ${c.history.commits.length} commits, ${fmtDate(c.history.first)} → ${fmtDate(c.history.lastDate)}`) : null,
    );
  }
  kids.push(h('div', { style: 'margin-top:8px' }, legendRows().map((r) =>
    h('div', { class: 'row' }, h('span', { class: 'sw', style: `background:#${r.c.getHexString()}` }), r.t, r.s ? h('span', { class: 'dim' }, r.s) : null))));
  side.replaceChildren(...kids.filter(Boolean));
}

/* ---------- traffic ---------- */

function setupCars(city) {
  if (city.carMesh) { city.group.remove(city.carMesh); city.carMesh.dispose(); city.carMesh.material.dispose(); city.carMesh = null; }
  city.cars = null;
  if (!S.traffic || !city.group) return;
  const cand = city.dirs.filter((d) => d.depth <= 2 && Math.min(d.rect.w, d.rect.h) > 7 && d.count > 0)
    .sort((a, b) => b.count - a.count).slice(0, 60);
  const cars = [];
  for (const d of cand) {
    const n = clamp(Math.round(Math.log2(d.count + 1)), 1, 6);
    for (let i = 0; i < n && cars.length < 300; i++) cars.push({ d, u: Math.random(), v: (4 + Math.random() * 5) * (Math.random() < 0.5 ? 1 : -1) });
  }
  if (!cars.length) return;
  const mesh = new THREE.InstancedMesh(boxGeo, new THREE.MeshBasicMaterial(), cars.length);
  mesh.frustumCulled = false;
  cars.forEach((c, i) => mesh.setColorAt(i, Math.random() < 0.5 ? C(0xfff1b0) : C(0xff6b6b)));
  city.cars = cars; city.carMesh = mesh;
  city.group.add(mesh);
}

const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _q = new THREE.Quaternion();
function updateCars(dt) {
  if (!S.traffic) return;
  const off = CITY / 2;
  for (const city of cities) {
    if (!city.cars) continue;
    city.cars.forEach((c, i) => {
      const r = c.d.rect, ins = Math.min(0.5, c.d.pad * 0.5), sz = Math.min(0.5, c.d.pad * 0.9);
      const w = Math.max(r.w - 2 * ins, 0.1), hh = Math.max(r.h - 2 * ins, 0.1), P = 2 * (w + hh);
      c.u = (c.u + (c.v * dt) / P + 1) % 1;
      let s = c.u * P, x, z, horiz;
      if (s < w) { x = s; z = 0; horiz = true; } else if ((s -= w) < hh) { x = w; z = s; horiz = false; }
      else if ((s -= hh) < w) { x = w - s; z = hh; horiz = true; } else { s -= w; x = 0; z = hh - s; horiz = false; }
      _p.set(r.x + ins + x - off, c.d.depth * PLATE_H + PLATE_H + 0.12, r.y + ins + z - off);
      _s.set(horiz ? sz * 2 : sz, sz * 0.8, horiz ? sz : sz * 2);
      city.carMesh.setMatrixAt(i, _m.compose(_p, _q, _s));
    });
    city.carMesh.instanceMatrix.needsUpdate = true;
  }
}

/* ---------- import lines ---------- */

function drawLines(city) {
  if (city.lines) { city.group.remove(city.lines); city.lines.geometry.dispose(); city.lines.material.dispose(); city.lines = null; }
  if (!S.showLines || !city.imports || !city.group) return;
  if (city.animUntil && performance.now() < city.animUntil) return;   // redrawn when the build animation ends
  const by = new Map(city.files.map((f) => [f.path, f]));
  const pos = [], col = [];
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), pt = new THREE.Vector3(), prev = new THREE.Vector3();
  const c1 = C(0x4de2ff), c2 = C(0xff4dd2), tmp = new THREE.Color();
  for (const e of city.imports.edges) {
    const A = by.get(e.from), B = by.get(e.to);
    if (!A || !B) continue;
    a.set(A.cx, A.top, A.cz); b.set(B.cx, B.top, B.cz);
    const dist = a.distanceTo(b);
    c.copy(a).add(b).multiplyScalar(0.5); c.y = Math.max(A.top, B.top) + 2 + dist * 0.3;
    const N = 14;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      pt.set(0, 0, 0).addScaledVector(a, (1 - t) * (1 - t)).addScaledVector(c, 2 * t * (1 - t)).addScaledVector(b, t * t);
      if (i) { pos.push(prev.x, prev.y, prev.z, pt.x, pt.y, pt.z); tmp.copy(c1).lerp(c2, t); col.push(tmp.r, tmp.g, tmp.b, tmp.r, tmp.g, tmp.b); }
      prev.copy(pt);
    }
  }
  if (!pos.length) return;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.75 }));
  lines.frustumCulled = false;
  city.lines = lines; city.group.add(lines);
}

/* ---------- camera moves ---------- */

let fly = null, beacon = null;
function clearBeacon() { if (beacon) { scene.remove(beacon); beacon.geometry.dispose(); beacon.material.dispose(); beacon = null; } }
function flyView(target, dist) {
  const dir = camera.position.clone().sub(controls.target).normalize();
  dir.y = Math.max(dir.y, 0.5); dir.normalize();
  fly = { t0: performance.now(), fromP: camera.position.clone(), fromT: controls.target.clone(), toP: target.clone().addScaledVector(dir, dist), toT: target };
}
function flyToFile(city, f) {
  clearBeacon();
  beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 60, 8), new THREE.MeshBasicMaterial({ color: 0xffe14d, transparent: true, opacity: 0.85 }));
  beacon.position.set(f.cx + city.offsetX, f.top + 30, f.cz);
  scene.add(beacon);
  flyView(new THREE.Vector3(f.cx + city.offsetX, f.top * 0.5, f.cz), 40);
}
function flyToDir(city, d) {
  clearBeacon();
  flyView(new THREE.Vector3(d.rect.x + d.rect.w / 2 - CITY / 2 + city.offsetX, 0, d.rect.y + d.rect.h / 2 - CITY / 2), Math.max(d.rect.w, d.rect.h) * 1.15 + 14);
}
function frameAll(dur = 900) {
  clearBeacon();
  const cx = ((cities.length - 1) * (CITY + GAP)) / 2, n = cities.length;
  fly = { t0: performance.now(), dur, fromP: camera.position.clone(), fromT: controls.target.clone(),
          toP: new THREE.Vector3(cx + 150 + (n - 1) * 90, 130 + (n - 1) * 60, 190 + (n - 1) * 90), toT: new THREE.Vector3(cx, 0, 0) };
}
function updateFly(now) {
  if (!fly) return;
  const k = Math.min((now - fly.t0) / (fly.dur || 900), 1), e = k * k * (3 - 2 * k);
  camera.position.lerpVectors(fly.fromP, fly.toP, e);
  controls.target.lerpVectors(fly.fromT, fly.toT, e);
  if (k >= 1) fly = null;
}

/* ---------- picking, hover, cards ---------- */

const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
let hovered = null, downAt = null;

function pick(ev) {
  const r = renderer.domElement.getBoundingClientRect();
  mouse.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(mouse, camera);
  let best = null;
  for (const city of cities) {
    for (const [type, mesh] of [['file', city.buildings], ['dir', city.plates]]) {
      if (!mesh || !mesh.count) continue;
      const hit = ray.intersectObject(mesh)[0];
      if (hit && (!best || hit.distance < best.dist)) best = { city, type, i: hit.instanceId, dist: hit.distance };
    }
  }
  return best;
}

function setHover(hit) {
  const key = hit && hit.type === 'file' ? hit : null;
  if (hovered && key && hovered.city === key.city && hovered.i === key.i) return;
  if (hovered && hovered.city.buildings && hovered.city.colArr[hovered.i]) paintHover(hovered.city, hovered.i, false);
  hovered = key;
  if (key) paintHover(key.city, key.i, true);
}

// colors a building and its rooftop crown together so the whole thing lights up
function paintHover(city, i, on) {
  const base = city.colArr[i], f = city.files[i];
  const c = on ? base.clone().lerp(C(0xffffff), 0.55) : base;
  city.buildings.setColorAt(i, c);
  city.buildings.instanceColor.needsUpdate = true;
  if (f && f.crownIdx !== undefined && city.crowns && city.crowns.instanceColor) {
    city.crowns.setColorAt(f.crownIdx, on ? c : base.clone().multiplyScalar(0.85));
    city.crowns.instanceColor.needsUpdate = true;
  }
}

const ghUrl = (city, f) => `https://github.com/${city.meta.owner}/${city.meta.repo}/blob/${encodeURIComponent(city.meta.ref)}/${f.path.split('/').map(encodeURIComponent).join('/')}`;

function showCard(...nodes) {
  const card = $('card');
  card.replaceChildren(h('button', { class: 'x', textContent: '✕', onclick: () => (card.style.display = 'none') }), ...nodes.filter(Boolean));
  card.style.display = 'block';
}
function fileCard(city, f) {
  showCard(
    h('h4', {}, f.path),
    h('div', { class: 'dim' }, `${fmtBytes(f.size)}${city.history ? ` · ${f.churn} commits in window${f.last ? ` · last ${fmtDate(f.last)}` : ''}${f.author ? ` · mostly ${f.author}` : ''}` : ''}`),
    h('div', {}, h('a', { href: ghUrl(city, f), target: '_blank', rel: 'noopener', textContent: 'Open on GitHub ↗' })),
  );
}
function dirCard(city, d) {
  const files = collectFiles(d), byExt = new Map();
  for (const f of files) { const e = byExt.get(f.ext) || { n: 0, size: 0 }; e.n++; e.size += f.size; byExt.set(f.ext, e); }
  const top = [...byExt.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 5);
  showCard(
    h('h4', {}, `📁 ${d.path || city.meta.repo}`),
    h('div', { class: 'dim' }, `${files.length.toLocaleString()} files · ${fmtBytes(d.size)}`),
    h('div', {}, top.map(([e, v]) => h('span', { class: 'dim', style: 'margin-right:10px' },
      h('span', { class: 'sw', style: `display:inline-block;vertical-align:middle;margin-right:4px;background:#${colorFor(e).getHexString()}` }), `.${e} ${v.n}`))),
    d.path ? h('div', {}, h('a', { href: `https://github.com/${city.meta.owner}/${city.meta.repo}/tree/${encodeURIComponent(city.meta.ref)}/${d.path.split('/').map(encodeURIComponent).join('/')}`, target: '_blank', rel: 'noopener', textContent: 'Open folder on GitHub ↗' })) : null,
  );
}

renderer.domElement.addEventListener('pointermove', (ev) => {
  if (walking) return;
  const hit = pick(ev);
  setHover(hit);
  const tip = $('tip');
  if (!hit) { tip.style.display = 'none'; renderer.domElement.style.cursor = 'default'; return; }
  const n = hit.type === 'file' ? hit.city.files[hit.i] : hit.city.dirs[hit.i];
  tip.style.display = 'block'; tip.style.left = ev.clientX + 14 + 'px'; tip.style.top = ev.clientY + 14 + 'px';
  tip.textContent = hit.type === 'file'
    ? `${n.path} — ${fmtBytes(n.size)}${hit.city.history ? ` — ${n.churn} commits` : ''}`
    : `📁 ${n.path || hit.city.meta.repo} — ${n.count} files, ${fmtBytes(n.size)} (click to zoom)`;
  renderer.domElement.style.cursor = 'pointer';
});
renderer.domElement.addEventListener('pointerdown', (ev) => { downAt = [ev.clientX, ev.clientY]; });
renderer.domElement.addEventListener('pointerup', (ev) => {
  if (walking || !downAt || Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]) > 4) return;
  const hit = pick(ev);
  if (!hit) return;
  if (hit.type === 'file') fileCard(hit.city, hit.city.files[hit.i]);
  else { const d = hit.city.dirs[hit.i]; flyToDir(hit.city, d); dirCard(hit.city, d); }
});

/* ---------- search ---------- */

const searchEl = $('search'), resultsEl = $('results');
let matches = [], activeIdx = 0;

function doSearch() {
  const q = searchEl.value.trim().toLowerCase();
  matches = [];
  if (q) {
    const terms = q.split(/\s+/), items = [];
    for (const city of cities) {
      for (const f of city.files) items.push({ kind: 'file', city, n: f });
      for (const d of city.dirs) if (d.path) items.push({ kind: 'dir', city, n: d });
    }
    for (const it of items) { const p = it.n.path.toLowerCase(); if (terms.every((t) => p.includes(t))) matches.push(it); }
    const score = (it) => (it.n.name.toLowerCase().includes(q) ? 0 : 1);
    matches.sort((a, b) => score(a) - score(b) || a.n.path.length - b.n.path.length);
    matches = matches.slice(0, 10);
  }
  activeIdx = 0;
  renderResults(q);
}
function renderResults(q) {
  if (!q) { resultsEl.style.display = 'none'; return; }
  resultsEl.style.display = 'block';
  if (!matches.length) { resultsEl.replaceChildren(h('div', { class: 'dim' }, 'No matches')); return; }
  resultsEl.replaceChildren(...matches.map((it, i) => {
    const row = h('div', { class: i === activeIdx ? 'on' : '' },
      h('span', {}, `${it.kind === 'dir' ? '📁 ' : ''}${cities.length > 1 ? `[${it.city.meta.repo}] ` : ''}${it.n.path}`),
      h('span', { class: 'dim' }, fmtBytes(it.n.size)));
    row.addEventListener('mousedown', (e) => { e.preventDefault(); choose(it); });
    return row;
  }));
}
function choose(it) {
  resultsEl.style.display = 'none'; searchEl.blur();
  if (it.kind === 'file') { flyToFile(it.city, it.n); fileCard(it.city, it.n); }
  else { flyToDir(it.city, it.n); dirCard(it.city, it.n); }
}
searchEl.addEventListener('input', doSearch);
searchEl.addEventListener('focus', doSearch);
searchEl.addEventListener('blur', () => setTimeout(() => (resultsEl.style.display = 'none'), 120));
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!matches.length) return;
    activeIdx = (activeIdx + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
    renderResults(searchEl.value.trim());
  } else if (e.key === 'Enter' && matches[activeIdx]) choose(matches[activeIdx]);
  else if (e.key === 'Escape') searchEl.blur();
});
addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName) && !searchEl.disabled) { e.preventDefault(); searchEl.focus(); }
});

/* ---------- history, time-lapse ---------- */

let histBusy = false;
async function ensureHistory() {
  const city = cities[0];
  if (!city) throw new Error('Build a city first.');
  if (city.history) return;
  if (histBusy) throw new Error('History is already loading…');
  histBusy = true;
  $('loadHist').disabled = true;
  try {
    const token = $('token').value.trim();
    const want = clamp(parseInt($('commitCount').value, 10) || 40, 5, 300);
    setNote('histStatus', 'Checking API quota…');
    progHist = { text: 'Checking your GitHub request quota…', frac: 0 };
    let n = want;
    try {
      const rem = await rateRemaining(token);
      n = Math.min(want, rem - 3);
      if (n < 5) throw new Error(`Only ${rem} GitHub API calls left this hour. Add a token or wait.`);
    } catch (e) { if (/calls left/.test(e.message)) throw e; }
    const { commits, partial } = await loadHistory(city.meta, token, n, (d, t) => {
      setNote('histStatus', `Reading commits ${d}/${t}…`);
      progHist = { text: `Reading commit history ${d}/${t}…`, frac: d / t };
    });
    if (cities[0] !== city) return;   // a different repo was built meanwhile
    if (!commits.length) throw new Error('No commit history came back (rate limit?).');
    city.history = summarizeHistory(commits);
    decorate(city); writeMatrices(city); recolorAll();
    const sl = $('tlSlider');
    sl.max = commits.length; sl.value = commits.length; sl.disabled = false; $('tlPlay').disabled = false;
    tl.active = false; tl.k = commits.length;
    setNote('histStatus', `Loaded ${commits.length} commits (${fmtDate(city.history.first)} → ${fmtDate(city.history.lastDate)})${partial ? ' — stopped early by rate limit' : ''}.`);
    setNote('tlLabel', 'Drag the slider or press Play.');
  } finally { histBusy = false; progHist = null; $('loadHist').disabled = false; }
}
const withHistory = async (fn) => { try { await ensureHistory(); fn(); } catch (e) { setNote('histStatus', e.message); setStatus(e.message, true); } };

function tlSet(k) {
  const c = cities[0];
  if (!c || !c.history) return;
  const n = c.history.commits.length;
  tl.k = k; tl.active = k < n;
  const cm = k > 0 && k <= n ? c.history.commits[k - 1] : null;
  tl.touched = new Set(tl.active && cm ? cm.files.map((f) => f.path) : []);
  setNote('tlLabel', !tl.active ? `Now — all ${n} commits applied` : k === 0 ? 'Before the window: only pre-existing files' : `#${k}/${n} ${fmtDate(cm.date)} ${cm.author}: ${cm.msg}`);
  writeMatrices(c); recolor(c);
}
$('tlSlider').addEventListener('input', (e) => { stopPlay(); tlSet(+e.target.value); });
function stopPlay() { if (tl.timer) { clearInterval(tl.timer); tl.timer = null; $('tlPlay').textContent = '▶ Play'; } }
$('tlPlay').addEventListener('click', () => {
  if (tl.timer) { stopPlay(); return; }
  const n = cities[0].history.commits.length;
  if (tl.k >= n) tl.k = 0;
  $('tlPlay').textContent = '⏸ Pause';
  tl.timer = setInterval(() => {
    const k = tl.k + 1;
    $('tlSlider').value = k; tlSet(k);
    if (k >= n) stopPlay();
  }, 450);
  $('tlSlider').value = tl.k; tlSet(tl.k);
});

/* ---------- walk / fly mode ---------- */

const pl = new PointerLockControls(camera, renderer.domElement);
const keys = new Set();
let walking = false;
function enterWalk() {
  if (!cities.length) return;
  walking = true; controls.enabled = false; fly = null;
  camera.position.set(cities[0].offsetX, 6, CITY / 2 + 14);
  camera.lookAt(cities[0].offsetX, 3, 0);
  $('tip').style.display = 'none';
  pl.lock();
  const hint = $('hint');
  hint.textContent = 'WASD move · mouse look · Space / C up & down · Shift faster · Esc to exit';
  hint.style.display = 'block'; setTimeout(() => (hint.style.display = 'none'), 4000);
  // If the browser refuses pointer lock, fall back to normal orbit controls.
  setTimeout(() => { if (walking && !pl.isLocked) exitWalk(); }, 900);
}
pl.addEventListener('unlock', () => exitWalk());
function exitWalk() {
  if (!walking) return;
  walking = false; keys.clear();
  const d = new THREE.Vector3(); camera.getWorldDirection(d);
  controls.target.copy(camera.position).addScaledVector(d, 40);
  controls.enabled = true; controls.update();
  $('hint').style.display = 'none';
}
addEventListener('keydown', (e) => { if (walking) keys.add(e.code); });
addEventListener('keyup', (e) => keys.delete(e.code));
function updateWalk(dt) {
  if (!walking || !pl.isLocked) return;
  const sp = (keys.has('ShiftLeft') ? 70 : 28) * dt;
  if (keys.has('KeyW')) pl.moveForward(sp);
  if (keys.has('KeyS')) pl.moveForward(-sp);
  if (keys.has('KeyD')) pl.moveRight(sp);
  if (keys.has('KeyA')) pl.moveRight(-sp);
  if (keys.has('Space')) camera.position.y += sp;
  if (keys.has('KeyC')) camera.position.y -= sp;
  camera.position.y = Math.max(camera.position.y, 1.5);
}

/* ---------- main flow ---------- */

function populateLang() {
  const cnt = new Map();
  for (const e of cities[0].entries) { const x = extOfPath(e.path); cnt.set(x, (cnt.get(x) || 0) + 1); }
  const top = [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  $('fLang').replaceChildren(h('option', { value: 'all', textContent: 'All' }), ...top.map(([x, n]) => h('option', { value: x, textContent: `.${x} (${n})` })));
  S.f.lang = 'all';
}

function resetUiForNewRepo() {
  stopPlay(); tl.active = false; tl.touched = new Set(); tl.k = 0;
  $('tlSlider').disabled = true; $('tlPlay').disabled = true; $('tlSlider').max = 0;
  setNote('histStatus', 'Unlocks churn, age, author colors and the time-lapse.');
  setNote('tlLabel', ''); setNote('impStatus', 'JS / TS / Python. Reads file contents, no API quota used.');
  $('card').style.display = 'none'; clearBeacon();
}

function rebuildAll(quick = true) { cities.forEach((c) => buildCityMesh(c, quick)); updateSun(); renderSide(); }

async function run(input) {
  const parsed = parseRepo(input);
  if (!parsed) { setStatus('That does not look like a GitHub repo link. Try https://github.com/owner/repo', true); return; }
  const id = ++runId;
  $('go').disabled = true;
  setStatus(`Fetching ${parsed.owner}/${parsed.repo}…`);
  showLoader(`${parsed.owner}/${parsed.repo}`);
  try {
    loaderAt(0);
    const meta = await loadRepo(parsed, $('token').value.trim(), () => loaderAt(1));
    if (id !== runId) return;
    loaderAt(2);
    await sleep(350);
    cities.forEach(disposeCityMesh);
    cities = [makeCity(meta, 0)];
    resetUiForNewRepo(); populateLang();
    if (S.color === 'diff' || S.color === 'age' || S.color === 'author') { S.color = 'type'; $('colorMode').value = 'type'; }
    if (S.height === 'churn') { S.height = 'size'; $('heightMode').value = 'size'; }
    camera.position.set(250, 230, 320); controls.target.set(0, 0, 0); fly = null;   // start high and far, then swoop in
    rebuildAll(false);
    loaderAt(3); hideLoader();
    frameAll(3400);
    if (!cities[0].files.length) throw new Error('This repo has no files to show.');
    searchEl.disabled = false; searchEl.value = '';
    setStatus(meta.truncated
      ? `Built ${cities[0].files.length.toLocaleString()} buildings. GitHub truncated this huge repo, so the city is partial.`
      : `Built ${cities[0].files.length.toLocaleString()} buildings. Click a building or district; open Controls for more.`);
    syncUrl();
    if (S.timelapse) autoTimelapse(id);
  } catch (e) { hideLoader(); setStatus(e.message || String(e), true); }
  finally { if (id === runId) $('go').disabled = false; }
}

async function addCompare() {
  if (!cities.length) { setStatus('Build a city first.', true); return; }
  const parsed = parseRepo($('compare').value);
  if (!parsed) { setStatus('Compare needs owner/repo or owner/repo@branch.', true); return; }
  setStatus(`Fetching ${parsed.owner}/${parsed.repo}…`);
  try {
    const meta = await loadRepo(parsed, $('token').value.trim());
    if (cities[1]) disposeCityMesh(cities[1]);
    cities = [cities[0], makeCity(meta, CITY + GAP)];
    S.color = 'diff'; $('colorMode').value = 'diff';
    buildCityMesh(cities[1]); updateSun(); recolorAll(); frameAll(2200);
    setStatus(`Compare: left = ${cities[0].meta.repo}@${cities[0].meta.ref}, right = ${meta.repo}@${meta.ref}. Red = only left, green = only right, amber = size changed.`);
    syncUrl();
  } catch (e) { setStatus(e.message || String(e), true); }
}
function clearCompare() {
  if (cities.length < 2) return;
  disposeCityMesh(cities[1]); cities = [cities[0]];
  if (S.color === 'diff') { S.color = 'type'; $('colorMode').value = 'type'; }
  updateSun(); recolorAll(); frameAll(); syncUrl();
}

/* ---------- share ---------- */

function shareUrl(embed = false) {
  const u = new URL(location.href.split('?')[0]);
  if (cities[0]) {
    u.searchParams.set('repo', `${cities[0].meta.owner}/${cities[0].meta.repo}`);
    u.searchParams.set('ref', cities[0].meta.ref);
  }
  if (cities[1]) u.searchParams.set('compare', `${cities[1].meta.owner}/${cities[1].meta.repo}@${cities[1].meta.ref}`);
  if (S.color !== 'type' && !['age', 'author'].includes(S.color)) u.searchParams.set('color', S.color);
  if (S.layout !== 'treemap') u.searchParams.set('layout', S.layout);
  if (S.night) u.searchParams.set('night', '1');
  if (S.traffic) u.searchParams.set('traffic', '1');
  if (embed) u.searchParams.set('embed', '1');
  return u.toString();
}
function syncUrl() { if (cities[0]) history.replaceState(null, '', shareUrl()); }

$('shot').addEventListener('click', () => {
  renderer.render(scene, camera);
  renderer.domElement.toBlob((blob) => {
    const a = h('a', { href: URL.createObjectURL(blob), download: `repo-city-${cities[0] ? cities[0].meta.repo : 'city'}.png` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
});
$('copyLink').addEventListener('click', async () => {
  if (!cities[0]) return;
  try { await navigator.clipboard.writeText(shareUrl()); setStatus('Link copied.'); } catch { prompt('Copy this link:', shareUrl()); }
});
$('embed').addEventListener('click', async () => {
  if (!cities[0]) return;
  const url = shareUrl(true), plain = shareUrl(false);
  const snippet = `<iframe src="${url}" width="800" height="520" style="border:0;border-radius:12px" loading="lazy"></iframe>\n\n` +
    `[![Repo City](https://img.shields.io/badge/Repo-City-5b8cff)](${plain})`;
  const box = $('embedBox'); box.style.display = 'block'; box.value = snippet; box.select();
  try { await navigator.clipboard.writeText(snippet); setStatus('Embed code copied (iframe + README badge).'); } catch { /* user can copy manually */ }
});

/* ---------- controls wiring ---------- */

$('go').addEventListener('click', () => run($('repo').value));
$('repo').addEventListener('keydown', (e) => { if (e.key === 'Enter') run($('repo').value); });
$('addCompare').addEventListener('click', addCompare);
$('clearCompare').addEventListener('click', clearCompare);
$('walk').addEventListener('click', enterWalk);
$('reset').addEventListener('click', () => { fly = null; frameAll(); });
$('loadHist').addEventListener('click', () => withHistory(() => {}));
$('night').addEventListener('change', (e) => { S.night = e.target.checked; syncUrl(); });
$('traffic').addEventListener('change', (e) => { S.traffic = e.target.checked; cities.forEach(setupCars); syncUrl(); });
$('showLines').addEventListener('change', (e) => { S.showLines = e.target.checked; cities.forEach(drawLines); });
$('layoutMode').addEventListener('change', (e) => { S.layout = e.target.value; rebuildAll(); syncUrl(); });

$('colorMode').addEventListener('change', (e) => {
  const v = e.target.value;
  const apply = () => { S.color = v; recolorAll(); syncUrl(); };
  if (v === 'diff' && cities.length < 2) { setStatus('Add a repo or branch under "Compare" first.', true); e.target.value = S.color; return; }
  if (v === 'age' || v === 'author') {
    setStatus('Loading commit history…');
    withHistory(() => { apply(); setStatus('History loaded.'); });
  } else apply();
});
$('heightMode').addEventListener('change', (e) => {
  const v = e.target.value;
  const apply = () => { S.height = v; cities.forEach((c) => { writeMatrices(c); drawLines(c); }); };
  if (v === 'churn') withHistory(() => { apply(); setStatus('Heights now show how often files changed.'); });
  else apply();
});

const filterIds = { fLock: 'lock', fMedia: 'media', fVendor: 'vendor', fTests: 'tests' };
for (const [id, key] of Object.entries(filterIds)) $(id).addEventListener('change', (e) => { S.f[key] = e.target.checked; rebuildAll(); });
$('fLang').addEventListener('change', (e) => { S.f.lang = e.target.value; rebuildAll(); });

$('loadImports').addEventListener('click', async () => {
  const city = cities[0];
  if (!city) return;
  $('loadImports').disabled = true;
  try {
    const res = await loadImports(city.meta, city.files, (d, t) => setNote('impStatus', `Reading source files ${d}/${t}…`));
    city.imports = res;
    S.showLines = true; $('showLines').checked = true;
    drawLines(city);
    setNote('impStatus', res.edges.length
      ? `${res.edges.length} import links from ${res.scanned} files (largest source files only).`
      : 'No JS/TS/Python imports found between files in this repo.');
  } catch (e) { setNote('impStatus', e.message); } finally { $('loadImports').disabled = false; }
});

/* ---------- build loader, progress pill, time-lapse option ---------- */

let runId = 0;
let progHist = null, progShown = false, progLast = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOADER_STEPS = ['Contacting GitHub', 'Reading the file tree', 'Planning the districts'];

function showLoader(name) {
  const el = $('loader');
  $('loaderTitle').textContent = `Surveying ${name}…`;
  $('loaderSteps').replaceChildren(...LOADER_STEPS.map((t) => h('li', {}, t)));
  el.classList.remove('hide'); el.style.display = 'flex';
}
function loaderAt(i) {
  [...$('loaderSteps').children].forEach((li, k) => { li.className = k < i ? 'done' : k === i ? 'active' : ''; });
}
function hideLoader() {
  const el = $('loader');
  el.classList.add('hide');
  setTimeout(() => { if (el.classList.contains('hide')) el.style.display = 'none'; }, 550);
}

function renderProgress(buildFrac) {
  const pill = $('progress');
  let text = null, frac = 0;
  if (progHist) { text = progHist.text; frac = progHist.frac; }
  else if (buildFrac != null) { text = 'Raising buildings…'; frac = buildFrac; }
  if (text == null) { if (progShown) { pill.style.display = 'none'; progShown = false; } return; }
  if (!progShown) { pill.style.display = 'block'; progShown = true; }
  if (text !== progLast) { $('progText').textContent = text; progLast = text; }
  $('progBar').firstElementChild.style.width = `${(frac * 100).toFixed(1)}%`;
}

async function autoTimelapse(id) {
  setStatus('City is rising. Reading commit history for the time-lapse next…');
  try {
    await ensureHistory();
    if (id !== runId || !cities[0] || !cities[0].history) return;
    while (cities[0] && cities[0].animUntil && performance.now() < cities[0].animUntil) await sleep(150);
    if (id !== runId) return;
    $('tlPlay').click();
    setStatus('Time-lapse playing. Use the slider under Controls → History to scrub.');
  } catch (e) { setStatus(`Time-lapse unavailable: ${e.message}`, true); }
}

function updateTlLabel() { $('optTlText').textContent = S.timelapse ? `⏱ Time-lapse (${S.tlCount})` : '⏱ Time-lapse'; }

function closeModal() { $('modal').classList.remove('open'); }
function openTlModal() {
  const token = $('token').value.trim();
  let rem = null;
  const sel = h('select', {}, ...[20, 40, 100, 200].map((n) => h('option', { value: n, textContent: `${n} commits`, selected: n === S.tlCount })));
  const quota = h('li', { class: 'warn' }, 'Checking how many GitHub requests you have left…');
  const est = h('div', { class: 'dim' });
  const refresh = () => {
    const n = +sel.value, usable = (rem ?? 0) - 3;
    est.textContent = `Estimated load time: roughly ${Math.max(4, Math.round(n * 0.18))}–${Math.max(8, Math.round(n * 0.4))} seconds, after the city has been built.`;
    if (rem == null) return;
    quota.className = usable < n ? 'warn bad' : 'warn';
    quota.textContent = `You have ${rem} GitHub requests left this hour${token ? '' : ' (no token)'}. This will use about ${n + 1}` +
      (usable < 5 ? ' — not enough, so the time-lapse will not run until your limit resets.' : usable < n ? `, so it will be cut to ${usable} commits.` : '.');
  };
  sel.addEventListener('change', refresh);
  rateRemaining(token).then((r) => { rem = r; refresh(); }).catch(() => { quota.textContent = 'Could not check your remaining GitHub requests.'; });
  refresh();

  $('modalBox').replaceChildren(
    h('h2', {}, '⏱ Build with a time-lapse?'),
    h('div', { class: 'dim' }, 'After the city is built, it replays the repo growing commit by commit.'),
    h('ul', {},
      h('li', { class: 'warn' }, 'It reads only the most recent commits, not the repo\'s whole history. Older files simply appear as "already there".'),
      h('li', {}, 'Every commit costs one GitHub API request. Without a token, GitHub allows just 60 requests per hour.'),
      quota,
      h('li', {}, 'If you run out, nothing can load from GitHub (new cities, compare, search of new repos) until the hour resets. A token raises the limit to 5,000 per hour.'),
      h('li', {}, 'The city appears first; the time-lapse starts by itself once the commits have loaded.')),
    h('label', {}, 'How many commits? ', sel),
    est,
    h('div', { class: 'actions' },
      h('button', { class: 'alt', textContent: 'Cancel', onclick: closeModal }),
      h('button', {
        textContent: 'Enable time-lapse',
        onclick: () => {
          S.timelapse = true; S.tlCount = +sel.value;
          $('commitCount').value = S.tlCount; $('optTl').checked = true; updateTlLabel(); closeModal();
          setStatus('Time-lapse enabled. It will run after the next "Build city".');
        },
      })));
  $('modal').classList.add('open');
}
$('optTl').addEventListener('click', (e) => {
  if (e.target.checked) { e.preventDefault(); openTlModal(); }   // stays unchecked until the user confirms
  else { S.timelapse = false; updateTlLabel(); }
});
$('modal').addEventListener('mousedown', (e) => { if (e.target === $('modal')) closeModal(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

// Controls drawer: sits below the top bar
const bar = $('bar'), panel = $('panel'), toggle = $('panelToggle');
function layoutChrome() {
  const top = bar.offsetHeight + 24;
  toggle.style.top = top + 'px';
  $('progress').style.top = top + 'px';
  panel.style.top = top + 40 + 'px';
  panel.style.maxHeight = `calc(100vh - ${top + 52}px)`;
}
new ResizeObserver(layoutChrome).observe(bar);
toggle.addEventListener('click', () => panel.classList.toggle('open'));
if (innerWidth > 900) panel.classList.add('open');
layoutChrome();

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  layoutChrome();
}
addEventListener('resize', resize);
resize();
applyTheme(true); updateSun();

let last = performance.now();
(function loop(now = performance.now()) {
  requestAnimationFrame(loop);
  const raw = (now - last) / 1000;
  const dt = Math.min(raw, 0.1);
  last = now;
  stepTheme(Math.min(raw, 0.5));   // theme glide follows real time, even when frames are slow
  updateFly(now); updateWalk(dt); updateCars(dt); animateCities(now);
  if (!walking) controls.update();
  renderer.render(scene, camera);
})();

/* ---------- startup from URL ---------- */

(async function init() {
  const qs = new URLSearchParams(location.search);
  if (qs.get('embed')) {
    document.body.classList.add('embed');
    const u = new URL(location.href); u.searchParams.delete('embed');
    $('embedA').href = u.toString();
  }
  if (qs.get('color') && [...$('colorMode').options].some((o) => o.value === qs.get('color'))) { S.color = qs.get('color'); $('colorMode').value = S.color; }
  if (qs.get('layout') === 'ordered') { S.layout = 'ordered'; $('layoutMode').value = 'ordered'; }
  if (qs.get('night')) { S.night = true; $('night').checked = true; applyTheme(true); }
  if (qs.get('traffic')) { S.traffic = true; $('traffic').checked = true; }
  if (!qs.get('repo')) return;
  const input = qs.get('ref') ? `${qs.get('repo')}@${qs.get('ref')}` : qs.get('repo');
  $('repo').value = input;
  const wantDiff = S.color === 'diff';
  if (wantDiff && !qs.get('compare')) { S.color = 'type'; $('colorMode').value = 'type'; }
  await run(input);
  if (qs.get('compare') && cities.length) { $('compare').value = qs.get('compare'); await addCompare(); }
})();
