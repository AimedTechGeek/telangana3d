// Telangana 3D water diorama: the state, or one district, as a terrain block cut out along its boundary,
// with rivers, canals, lift links, tanks and works draped on top. Data comes from build_diorama.py
// (web/data/diorama/); one scene unit is one kilometre, x east, z south, y up.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { loadModels, buildObjects } from './diorama-objects.js';

const DATA = 'data/diorama/';
const STATE_SLUG = 'telangana';
const RELIEF_SHARE = 0.045;            // default exaggeration lifts the relief to this share of the block's width
const EXAG_MIN = 1, EXAG_MAX = 40;
const BASE_SHARE = 0.03;               // block thickness below its lowest point, share of width
const LINE_LIFT_M = 3;                 // ribbons sit this far above the ground (before exaggeration)
const GRADIENT_WINDOW_M = 1500;
const GRADIENT_STOPS = [[0, '#2e7d32'], [0.15, '#2a6fd6'], [0.4, '#d9534f'], [1, '#222831']];   // % slope; Telangana's rivers fall well under 1 %
const ELEV_STOPS = [[0, '#d7e3c4'], [0.3, '#eef0de'], [0.6, '#f3ead7'], [0.85, '#e4d2b3'], [1, '#cdb48f']];
const COLOURS = {
  river: '#1f6fc4', water: '#5aa6e0', canal: '#c2410c', main: '#9a3412', tunnel: '#7c2d12', building: '#f59e0b',
  pipe: '#d4895a', border: '#41506b', hot: '#b9742b', wallTop: '#a3ad86', wallBottom: '#7a6650',
  link: { operational: '#0f766e', 'in progress': '#f59e0b', planned: '#a855f7' },
  dam: '#8b5e3c', pumpWall: '#e7e1d6', pumpRoof: '#c2410c',
};
const DEBUG = new URLSearchParams(location.search).has('debug');

const $ = (id) => document.getElementById(id);
const canvas = $('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene();
scene.background = new THREE.Color('#e9eef3');
const camera = new THREE.PerspectiveCamera(35, 1, 0.05, 5000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.47;
controls.screenSpacePanning = false;
controls.autoRotateSpeed = 0.6;

scene.add(new THREE.HemisphereLight('#ffffff', '#b9ab95', 1.6));
const sun = new THREE.DirectionalLight('#fff6e8', 2.4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.02;
scene.add(sun, sun.target);

let manifest = null, region = null, grid = null, vectors = null, root = null, topology = null, objects = null, buildings = null;
let exag = 10, mode = 'works', hotDistrict = null, hotMesh = null, labels = [];
const labelBox = $('labels');

// ---------- helpers ----------
function rampColour(stops, t) {
  const c = new THREE.Color();
  if (t <= stops[0][0]) return c.set(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1], [t1, c1] = stops[i];
      return c.set(c0).lerp(new THREE.Color(c1), (t - t0) / (t1 - t0));
    }
  }
  return c.set(stops[stops.length - 1][1]);
}
const cssRamp = (stops) => `linear-gradient(90deg, ${stops.map(([t, c]) => `${c} ${t * 100}%`).join(', ')})`;
const fmt = (n) => Math.round(n).toLocaleString('en-IN');

// Ground height (metres) at local km coordinates, bilinear between cell centres; NaN outside the region.
function groundM(x, z) {
  const cellKm = region.cell / 1000;
  const fx = x / cellKm - 0.5, fz = z / cellKm - 0.5;
  const i = Math.floor(fx), j = Math.floor(fz);
  if (i < 0 || j < 0 || i >= region.nx - 1 || j >= region.ny - 1) return NaN;
  const tx = fx - i, tz = fz - j, n = region.nx, h = grid;
  const a = h[j * n + i], b = h[j * n + i + 1], c = h[(j + 1) * n + i], d = h[(j + 1) * n + i + 1];
  const vals = [a, b, c, d].filter((v) => v !== manifest.nodata);
  if (vals.length < 4) return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : NaN;
  // Same split as the mesh (diagonal b-c), so a draped line lies exactly on the drawn facets.
  return tx + tz <= 1 ? a + (b - a) * tx + (c - a) * tz : d + (c - d) * (1 - tx) + (b - d) * (1 - tz);
}
// Like groundM, but a point just outside the block (a border river) takes the nearest edge height.
function groundNearM(x, z) {
  const m = groundM(x, z);
  if (Number.isFinite(m)) return m;
  const c = region.cell / 1000;
  for (const r of [1, 2]) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      const n = groundM(x + dx * r * c, z + dz * r * c);
      if (Number.isFinite(n)) return n;
    }
  }
  return NaN;
}
const yOf = (m) => (m - region.min) * exag / 1000;

// ---------- terrain block ----------
function buildTerrain(waterTexture) {
  const { nx, ny, cell, nodata } = { ...region, nodata: manifest.nodata };
  const cellKm = cell / 1000;
  const W = nx * cellKm, H = ny * cellKm;
  const pos = new Float32Array(nx * ny * 3), elev = new Float32Array(nx * ny), uv = new Float32Array(nx * ny * 2);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i, m = grid[k] === nodata ? region.min : grid[k];
      const x = (i + 0.5) * cellKm, z = (j + 0.5) * cellKm;
      pos.set([x, yOf(m), z], k * 3);
      elev[k] = m;
      uv.set([x / W, z / H], k * 2);
    }
  }
  const { index, boundary } = topology ??= buildTopology();
  const top = new THREE.BufferGeometry();
  top.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  top.setAttribute('elev', new THREE.BufferAttribute(elev, 1));
  top.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  top.setIndex(new THREE.BufferAttribute(index, 1));
  const topMesh = new THREE.Mesh(top, terrainMaterial(waterTexture));
  topMesh.receiveShadow = topMesh.castShadow = true;

  // Walls: every triangle edge used once is on the boundary; drop it to the floor.
  const base = -Math.max(W, H) * BASE_SHARE;
  const wall = [], wallColour = [];
  const cTop = new THREE.Color(COLOURS.wallTop), cBottom = new THREE.Color(COLOURS.wallBottom);
  for (let e = 0; e < boundary.length; e += 2) {
    const u = boundary[e], v = boundary[e + 1];
    const ux = pos[u * 3], uy = pos[u * 3 + 1], uz = pos[u * 3 + 2];
    const vx = pos[v * 3], vy = pos[v * 3 + 1], vz = pos[v * 3 + 2];
    wall.push(ux, uy, uz, ux, base, uz, vx, vy, vz, vx, vy, vz, ux, base, uz, vx, base, vz);
    for (const c of [cTop, cBottom, cTop, cTop, cBottom, cBottom]) wallColour.push(c.r, c.g, c.b);
  }
  return finishTerrain(topMesh, wall, wallColour, base, W, H);
}

// Triangles and boundary edges of the region's mask; they do not depend on the exaggeration, so they are built once per region.
function buildTopology() {
  const { nx, ny } = region, nodata = manifest.nodata;
  const index = [], edges = new Map();
  const addTri = (a, b, c) => {
    index.push(a, b, c);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const key = u < v ? `${u},${v}` : `${v},${u}`;
      const e = edges.get(key);
      if (e) e.n++; else edges.set(key, { u, v, n: 1 });
    }
  };
  const inside = (k) => grid[k] !== nodata;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      const ma = inside(a), mb = inside(b), mc = inside(c), md = inside(d);
      const count = ma + mb + mc + md;
      if (count === 4) { addTri(a, c, b); addTri(b, c, d); }
      else if (count === 3) {
        if (!md) addTri(a, c, b); else if (!ma) addTri(b, c, d); else if (!mb) addTri(a, c, d); else addTri(a, d, b);
      }
    }
  }
  const boundary = [];
  for (const { u, v, n } of edges.values()) if (n === 1) boundary.push(u, v);
  return { index: new Uint32Array(index), boundary };
}

function finishTerrain(topMesh, wall, wallColour, base, W, H) {
  const wallGeom = new THREE.BufferGeometry();
  wallGeom.setAttribute('position', new THREE.Float32BufferAttribute(wall, 3));
  wallGeom.setAttribute('color', new THREE.Float32BufferAttribute(wallColour, 3));
  wallGeom.computeVertexNormals();
  const wallMesh = new THREE.Mesh(wallGeom, new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 1, side: THREE.DoubleSide }));
  wallMesh.castShadow = true;

  const floor = new THREE.Mesh(new THREE.CircleGeometry(Math.max(W, H) * 1.6, 64).rotateX(-Math.PI / 2),
                               new THREE.ShadowMaterial({ opacity: 0.12 }));
  floor.position.set(W / 2, base - 0.001, H / 2);
  floor.receiveShadow = true;
  return [topMesh, wallMesh, floor];
}

function contourStep(relief) {
  const raw = relief / 14;
  return [5, 10, 20, 25, 50, 100, 200].find((s) => s >= raw) ?? 200;
}

function terrainMaterial(waterTexture) {
  const mat = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.95, metalness: 0 });
  const relief = Math.max(1, region.max - region.min);
  const stops = ELEV_STOPS.map(([t, c]) => new THREE.Color(c));
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMin = { value: region.min };
    shader.uniforms.uRelief = { value: relief };
    shader.uniforms.uStep = { value: contourStep(relief) };
    shader.uniforms.uWater = { value: waterTexture };
    shader.uniforms.uWaterColour = { value: new THREE.Color(COLOURS.water) };
    shader.uniforms.uStops = { value: stops };
    shader.uniforms.uStopT = { value: ELEV_STOPS.map(([t]) => t) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float elev;\nvarying float vElev;\nvarying vec2 vUvD;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvElev = elev;\nvUvD = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying float vElev; varying vec2 vUvD;
        uniform float uMin, uRelief, uStep; uniform sampler2D uWater; uniform vec3 uWaterColour;
        uniform vec3 uStops[${stops.length}]; uniform float uStopT[${stops.length}];
        vec3 elevRamp(float t) {
          vec3 c = uStops[0];
          for (int i = 1; i < ${stops.length}; i++) c = mix(c, uStops[i], smoothstep(uStopT[i - 1], uStopT[i], t));
          return c;
        }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb = elevRamp(clamp((vElev - uMin) / uRelief, 0.0, 1.0));
        float h = vElev / uStep;
        float w = fwidth(h);
        float line = 1.0 - smoothstep(0.0, w * 1.2, min(fract(h), 1.0 - fract(h)));
        float major = step(0.5, 1.0 - abs(mod(floor(h + 0.5), 5.0)));
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.45, 0.42, 0.36), line * (0.18 + 0.22 * major) * (1.0 - smoothstep(0.3, 1.0, w)));
        float water = texture2D(uWater, vUvD).r;
        diffuseColor.rgb = mix(diffuseColor.rgb, uWaterColour, water * 0.92);`);
  };
  return mat;
}

// ---------- ribbons ----------
function smoothedSlopes(pts) {
  // pts: [[x, z, metres]] in km/km/m; returns % slope per point, averaged over GRADIENT_WINDOW_M of line.
  const dist = [0];
  for (let i = 1; i < pts.length; i++) dist.push(dist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) * 1000);
  const half = GRADIENT_WINDOW_M / 2;
  let lo = 0, hi = 0;
  return pts.map((p, i) => {
    while (dist[i] - dist[lo] > half) lo++;
    while (hi < pts.length - 1 && dist[hi + 1] - dist[i] <= half) hi++;
    const run = dist[hi] - dist[lo];
    return run > 0 ? Math.abs(pts[hi][2] - pts[lo][2]) / run * 100 : 0;
  });
}

function ribbonGeometry(lines, widthOf, colourOf, { dash = () => false, slopes = false } = {}) {
  const pos = [], col = [], side = [];
  const lift = LINE_LIFT_M * exag / 1000;
  for (const line of lines) {
    const raw = line.p, pts = [];
    for (let i = 0; i < raw.length; i += 2) {
      const x = raw[i] / 1000, z = raw[i + 1] / 1000, m = groundNearM(x, z);
      if (Number.isFinite(m)) pts.push([x, z, m]);
    }
    if (pts.length < 2) continue;
    const w = widthOf(line) / 2, isDash = dash(line);
    const base = new THREE.Color(colourOf(line));
    const slope = slopes ? smoothedSlopes(pts) : null;
    let prev = null;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b[0] - a[0], tz = b[1] - a[1];
      const len = Math.hypot(tx, tz) || 1;
      tx /= len; tz /= len;
      const [x, z] = pts[i];
      const lx = x - tz * w, lz = z + tx * w, rx = x + tz * w, rz = z - tx * w;
      const ly = yOf(groundM(lx, lz) || pts[i][2]) + lift, ry = yOf(groundM(rx, rz) || pts[i][2]) + lift;
      const cy = yOf(pts[i][2]) + lift;
      const c = slope ? rampColour(GRADIENT_STOPS, slope[i]) : base;
      // Each vertex sits on the centre line at its edge's height; `side` holds the offset to the edge, which the
      // shader shrinks close up so a line does not turn into a band hundreds of metres wide.
      const cur = { l: [x, Math.max(ly, cy), z], r: [x, Math.max(ry, cy), z], ls: [lx - x, 0, lz - z], rs: [rx - x, 0, rz - z], c };
      if (prev && !(isDash && i % 2 === 0)) {
        pos.push(...prev.l, ...cur.l, ...prev.r, ...prev.r, ...cur.l, ...cur.r);
        side.push(...prev.ls, ...cur.ls, ...prev.rs, ...prev.rs, ...cur.ls, ...cur.rs);
        for (const cc of [prev.c, cur.c, prev.c, prev.c, cur.c, cur.c]) col.push(cc.r, cc.g, cc.b);
      }
      prev = cur;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('side', new THREE.Float32BufferAttribute(side, 3));
  return g;
}

function ribbonMesh(geometry, order, opacity = 1) {
  const mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: opacity < 1, opacity,
                                            polygonOffset: true, polygonOffsetFactor: -2 - order, polygonOffsetUnits: -4 - order });
  const fullWidthAt = Math.max(region.nx, region.ny) * region.cell / 1000 * 0.6;   // camera distance where lines get their full width
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 side;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 centreWorld = (modelMatrix * vec4(position, 1.0)).xyz;
        transformed += side * clamp(distance(cameraPosition, centreWorld) / ${fullWidthAt.toFixed(3)}, 0.015, 1.0);`);
  };
  mat.customProgramCacheKey = () => `ribbon-${fullWidthAt.toFixed(3)}`;
  const mesh = new THREE.Mesh(geometry, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = order;
  return mesh;
}

function buildLines() {
  const group = new THREE.Group();
  const kmWide = Math.max(region.nx, region.ny) * region.cell / 1000;
  const unit = kmWide / (region.kind === 'state' ? 360 : 330);
  const slopes = mode === 'gradient';
  const riverWidth = (r) => unit * Math.min(3, Math.max(0.5, 0.35 + 0.42 * Math.log10(Math.max(1, r.q))));
  group.add(ribbonMesh(ribbonGeometry(vectors.rivers, riverWidth, () => COLOURS.river, { slopes }), 1));
  const canalColour = (c) => (c.c ? COLOURS.building : c.k === 'tunnel' ? COLOURS.tunnel : c.k === 'main' ? COLOURS.main : COLOURS.canal);
  group.add(ribbonMesh(ribbonGeometry(vectors.canals, (c) => unit * (c.k === 'main' ? 0.9 : 0.55), canalColour,
                                      { dash: (c) => c.k === 'tunnel', slopes }), 2));
  group.add(ribbonMesh(ribbonGeometry(vectors.conduits, () => unit * 0.4, (c) => (c.c ? COLOURS.building : c.k === 'tunnel' ? COLOURS.tunnel : COLOURS.pipe),
                                      { dash: (c) => c.k === 'tunnel' }), 3));
  group.add(ribbonMesh(ribbonGeometry(vectors.links, () => unit * 1.3, (l) => COLOURS.link[l.st] ?? COLOURS.link.planned,
                                      { dash: (l) => l.st !== 'operational' }), 4, 0.9));
  if (vectors.districts) {
    const rings = vectors.districts.flatMap((d) => d.rings.map((p) => ({ p })));
    group.add(ribbonMesh(ribbonGeometry(rings, () => unit * 0.35, () => COLOURS.border), 5, 0.55));
  }
  return group;
}

// ---------- works ----------
function buildWorks() {
  const group = new THREE.Group();
  const kmWide = Math.max(region.nx, region.ny) * region.cell / 1000;
  const s = kmWide / (region.kind === 'state' ? 160 : 120);
  const damMat = new THREE.MeshStandardMaterial({ color: COLOURS.dam, flatShading: true });
  const damGhost = new THREE.MeshStandardMaterial({ color: COLOURS.dam, transparent: true, opacity: 0.45 });
  const place = (obj, x, z, info) => {
    const m = groundM(x, z);
    if (!Number.isFinite(m)) return;
    obj.position.set(x, yOf(m), z);
    obj.traverse((o) => { o.castShadow = true; o.userData.info = info; });
    group.add(obj);
  };
  const withCrest = new Set(vectors.crests.map((c) => c.n));
  for (const d of vectors.dams.filter((d) => !withCrest.has(d.n))) {
    const body = new THREE.Mesh(new THREE.BoxGeometry(s * 1.4, s * 0.55, s * 0.32).translate(0, s * 0.2, 0),
                                d.st === 'operational' ? damMat : damGhost);
    place(body, d.x / 1000, d.y / 1000, { title: d.n, lines: [d.k, d.st, d.h ? `${d.h} m high` : ''] });
  }
  return group;
}

// ---------- labels ----------
function buildLabels() {
  labelBox.replaceChildren();
  labels = [];
  const add = (text, x, z, cls, extra = {}) => {
    const el = document.createElement('div');
    el.className = `lbl ${cls}`;
    el.textContent = text;
    labelBox.append(el);
    labels.push({ el, x, z, ...extra });
    return el;
  };
  if (vectors.districts) {
    for (const d of vectors.districts) {
      const el = add(d.n, d.label[0] / 1000, d.label[1] / 1000, 'district', { slug: d.slug });
      el.addEventListener('click', () => { location.hash = `d=${d.slug}`; });
      el.addEventListener('pointerenter', () => setHotDistrict(d));
      el.addEventListener('pointerleave', () => setHotDistrict(null));
    }
    const names = new Set(vectors.districts.map((d) => d.n));
    for (const c of vectors.cities.filter((c) => (c.pop ?? 0) >= 1e6 && !names.has(c.n))) add(c.n, c.x / 1000, c.y / 1000, 'city');
  } else {
    for (const c of vectors.cities) add(`${c.n} · ${fmt(c.e)} m`, c.x / 1000, c.y / 1000, 'city');
    for (const d of vectors.dams) add(d.n, d.x / 1000, d.y / 1000, 'work');
    for (const b of vectors.barrages) add(b.n, (b.p[0] + b.p[2]) / 2000, (b.p[1] + b.p[3]) / 2000, 'work');
    for (const p of vectors.pumps) add(p.n, p.x / 1000, p.y / 1000, 'work');
  }
  for (const l of labels) l.y = Number.isFinite(groundM(l.x, l.z)) ? groundM(l.x, l.z) : region.min;
}

const tmp = new THREE.Vector3();
function placeLabels() {
  const w = canvas.clientWidth, h = canvas.clientHeight, taken = [];
  for (const l of labels) {
    tmp.set(l.x, yOf(l.y), l.z).applyMatrix4(root.matrixWorld).project(camera);
    const px = (tmp.x + 1) / 2 * w, py = (1 - tmp.y) / 2 * h;
    l.w ??= l.el.offsetWidth || 80;
    const box = [px - l.w / 2, py - 16, px + l.w / 2, py];
    const clash = taken.some((t) => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1]);
    const visible = tmp.z < 1 && Math.abs(tmp.x) < 1.05 && Math.abs(tmp.y) < 1.05 && !clash;
    l.el.style.display = visible ? '' : 'none';
    if (!visible) continue;
    taken.push(box);
    l.el.style.transform = `translate(${px}px, ${py}px) translate(-50%, -100%)`;
  }
}

// ---------- picking (ray march over the height grid) ----------
const raycaster = new THREE.Raycaster(), pointer = new THREE.Vector2();
function pickGround(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  pointer.set((clientX - rect.left) / rect.width * 2 - 1, -(clientY - rect.top) / rect.height * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const { origin, direction } = raycaster.ray;
  const stepKm = region.cell / 1000 / 2;
  const reach = Math.max(region.nx, region.ny) * region.cell / 1000 * 4;
  for (let t = 0; t < reach; t += stepKm) {
    const x = origin.x + direction.x * t, y = origin.y + direction.y * t, z = origin.z + direction.z * t;
    if (y < yOf(region.min) - 1) break;
    const m = groundM(x, z);
    if (Number.isFinite(m) && y <= yOf(m)) return { x, z, m };
  }
  return null;
}

function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i] / 1000, zi = ring[i + 1] / 1000, xj = ring[j] / 1000, zj = ring[j + 1] / 1000;
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
const districtAt = (x, z) => vectors.districts?.find((d) => d.rings.some((r) => pointInRing(x, z, r))) ?? null;

function setHotDistrict(d) {
  if (d === hotDistrict) return;
  hotDistrict = d;
  if (hotMesh) { root.remove(hotMesh); hotMesh.geometry.dispose(); hotMesh = null; }
  for (const l of labels) l.el.classList.toggle('hot', !!d && l.slug === d.slug);
  canvas.style.cursor = d ? 'pointer' : '';
  if (!d) return;
  const unit = Math.max(region.nx, region.ny) * region.cell / 1000 / 360;
  hotMesh = ribbonMesh(ribbonGeometry(d.rings.map((p) => ({ p })), () => unit * 1.4, () => COLOURS.hot), 6);
  root.add(hotMesh);
}

const tip = $('tip');
function showTip(x, y, title, lines = []) {
  tip.hidden = false;
  tip.innerHTML = `${title}${lines.filter(Boolean).map((l) => `<small>${l}</small>`).join('')}`;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}

let pendingMove = null;
canvas.addEventListener('pointermove', (e) => { pendingMove = e; });
canvas.addEventListener('pointerleave', () => { pendingMove = null; tip.hidden = true; setHotDistrict(null); });
function handleMove() {
  if (!pendingMove || !region) return;
  const e = pendingMove; pendingMove = null;
  const rect = canvas.getBoundingClientRect(), sx = e.clientX - rect.left, sy = e.clientY - rect.top;
  pointer.set(sx / rect.width * 2 - 1, -sy / rect.height * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const hit = raycaster.intersectObjects(root.userData.works.children, true)[0];
  const info = hit && (hit.object.userData.info ?? hit.object.parent?.userData.info
                       ?? hit.object.parent?.userData.infoOf?.(hit.instanceId));
  if (info) {
    const { title, lines } = info;
    showTip(sx, sy, title, lines);
    return;
  }
  const g = pickGround(e.clientX, e.clientY);
  if (!g) { tip.hidden = true; setHotDistrict(null); return; }
  const d = districtAt(g.x, g.z);
  setHotDistrict(d);
  showTip(sx, sy, d ? d.n : region.name, [`${fmt(g.m)} m above sea level`]);
}

let downAt = null;
canvas.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
canvas.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4 || e.button !== 0) return;
  const g = pickGround(e.clientX, e.clientY);
  const d = g && districtAt(g.x, g.z);
  if (d) location.hash = `d=${d.slug}`;
});

// ---------- loading a region ----------
function defaultExaggeration(r) {
  const widthM = Math.max(r.nx, r.ny) * r.cell;
  return Math.round(Math.min(EXAG_MAX, Math.max(EXAG_MIN, RELIEF_SHARE * widthM / Math.max(50, r.max - r.min))));
}

function frameCamera() {
  const W = region.nx * region.cell / 1000, H = region.ny * region.cell / 1000, size = Math.max(W, H);
  controls.target.set(W / 2 - size * 0.12, yOf((region.min + region.max) / 2) * 0.4, H / 2 + size * 0.04);
  camera.position.set(controls.target.x - size * 0.05, size * 0.86, controls.target.z + size * 1.08);
  camera.near = size / 500; camera.far = size * 20; camera.updateProjectionMatrix();
  controls.minDistance = size * 0.004; controls.maxDistance = size * 4;
  sun.position.set(W / 2 - size, size * 1.2, H / 2 - size * 0.6);
  sun.target.position.set(W / 2, 0, H / 2);
  Object.assign(sun.shadow.camera, { left: -size * 0.9, right: size * 0.9, top: size * 0.9, bottom: -size * 0.9, near: size * 0.1, far: size * 4 });
  sun.shadow.camera.updateProjectionMatrix();
  controls.update();
}

function rebuild(keepCamera = false) {
  if (root) {
    scene.remove(root);
    root.traverse((o) => { o.geometry?.dispose(); if (o.material) [].concat(o.material).forEach((m) => m.dispose()); });
  }
  hotDistrict = null; hotMesh = null;
  root = new THREE.Group();
  root.add(...buildTerrain(waterTexture));
  root.add(buildLines());
  const works = buildWorks();
  root.add(works);
  root.userData.works = works;
  objects = buildObjects({ region, vectors, ground: groundNearM, yOf, exag, buildings });
  root.add(objects.group);
  works.add(objects.pickables);
  scene.add(root);
  root.updateMatrixWorld();
  buildLabels();
  if (!keepCamera) frameCamera();
  objects.update(camera.position.distanceTo(controls.target));
}

let waterTexture = null, loadToken = 0;
async function loadRegion(slug) {
  const token = ++loadToken;
  const meta = manifest.regions.find((r) => r.slug === slug) ?? manifest.regions[0];
  $('loading').hidden = false;
  tip.hidden = true;
  const [buf, vec, tex, bld] = await Promise.all([
    fetch(`${DATA}${meta.slug}.bin`).then((r) => r.arrayBuffer()),
    fetch(`${DATA}${meta.slug}.json`).then((r) => r.json()),
    new THREE.TextureLoader().loadAsync(`${DATA}${meta.slug}.png`),
    meta.buildings ? fetch(`${DATA}${meta.slug}.buildings.bin`).then((r) => r.arrayBuffer()) : null,
  ]);
  if (token !== loadToken) return;
  region = meta; grid = new Int16Array(buf); vectors = vec; topology = null; buildings = bld ? new Int16Array(bld) : null;
  tex.flipY = false; tex.colorSpace = THREE.NoColorSpace; tex.anisotropy = 4; tex.needsUpdate = true;
  waterTexture?.dispose(); waterTexture = tex;
  exag = defaultExaggeration(region);
  $('exag').value = exag; $('exag-out').textContent = exag;
  rebuild();
  updateText();
  $('loading').hidden = true;
  if (DEBUG) document.title = `READY ${region.slug}`;
  if (DEBUG) window.dio = { camera, controls, vectors, region, ground: groundNearM, yOf };
}

function updateText() {
  const isState = region.kind === 'state';
  $('title').textContent = region.name;
  $('bar-region').textContent = region.name;
  $('kicker').textContent = isState ? 'India' : 'Telangana';
  $('lede').textContent = isState ? 'Click a district to open it as its own block. Rivers, canals and the Kaleshwaram lifts sit on the ground they cross.'
                                  : 'The district as its own block: every tank, canal and stream the map knows, on the ground it sits on.';
  $('st-area').textContent = fmt(region.area_km2);
  $('st-relief').textContent = `${fmt(region.min)}–${fmt(region.max)}`;
  $('st-water').textContent = fmt(region.water_count);
  $('elev-min').textContent = `${fmt(region.min)} m`;
  $('elev-max').textContent = `${fmt(region.max)} m`;
  $('btn-back').hidden = isState;
  document.querySelectorAll('#district-list a').forEach((a) => a.classList.toggle('on', a.dataset.slug === region.slug));
  document.title = DEBUG ? document.title : `${region.name} · 3D Water Diorama`;
}

// ---------- UI ----------
$('elev-ramp').style.background = cssRamp(ELEV_STOPS);
let rebuildQueued = false;
const queueRebuild = () => {
  if (rebuildQueued) return;
  rebuildQueued = true;
  requestAnimationFrame(() => { rebuildQueued = false; rebuild(true); });
};
$('exag').addEventListener('input', (e) => {
  exag = Number(e.target.value);
  $('exag-out').textContent = exag;
  queueRebuild();
});
document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => {
  mode = b.dataset.mode;
  document.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('on', x === b));
  $('legend-works').hidden = mode !== 'works';
  $('legend-gradient').hidden = mode !== 'gradient';
  rebuild(true);
}));
$('btn-districts').addEventListener('click', () => { $('districts').hidden = !$('districts').hidden; $('btn-districts').classList.toggle('on', !$('districts').hidden); });
$('btn-close').addEventListener('click', () => { $('districts').hidden = true; $('btn-districts').classList.remove('on'); });
$('btn-back').addEventListener('click', () => { location.hash = ''; });
const dolly = (f) => { camera.position.sub(controls.target).multiplyScalar(f).add(controls.target); controls.update(); };
$('zoom-in').addEventListener('click', () => dolly(0.8));
$('zoom-out').addEventListener('click', () => dolly(1.25));
$('reset').addEventListener('click', frameCamera);
$('spin').addEventListener('click', () => { controls.autoRotate = !controls.autoRotate; $('spin').classList.toggle('on', controls.autoRotate); });

const slugFromHash = () => new URLSearchParams(location.hash.slice(1)).get('d') ?? STATE_SLUG;
addEventListener('hashchange', () => loadRegion(slugFromHash()));

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);

function frame() {
  requestAnimationFrame(frame);
  controls.update();
  if (root) { handleMove(); placeLabels(); objects.update(camera.position.distanceTo(controls.target)); }
  renderer.render(scene, camera);
}

manifest = await fetch(`${DATA}manifest.json`).then((r) => {
  if (!r.ok) throw new Error('web/data/diorama is missing: run uv run python build_diorama.py');
  return r.json();
});
$('district-list').replaceChildren(...manifest.regions.filter((r) => r.kind === 'district').map((r) => {
  const li = document.createElement('li'), a = document.createElement('a');
  a.href = `#d=${r.slug}`; a.textContent = r.name; a.dataset.slug = r.slug;
  li.append(a);
  return li;
}));
await loadModels();
resize();
frame();
await loadRegion(slugFromHash());
