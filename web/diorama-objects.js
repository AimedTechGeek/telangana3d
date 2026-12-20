// Objects that stand on the diorama's terrain: barrages bay by bay, dam embankments, pump houses, trees, villages
// and one city's buildings. Models come from blender/diorama_assets.py (web/models/*.glb); if one fails to load a
// plain box stands in. Everything that repeats is an InstancedMesh.
//
// Sizes: barrages keep their real length and gate count; their height follows the terrain's vertical exaggeration
// so they meet the (exaggerated) banks. Pump houses, trees and village houses are real size close up and grow
// with camera distance (screen boost) so they stay visible; the city's buildings are always real footprints.
// From afar, barrages, dams and pump houses are also drawn as landmarks: scaled up about their own centre so they
// stay a readable share of the view (as a ski chart draws its lifts), back to real size as the camera comes close.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const MODEL_NAMES = ['barrage_bay', 'barrage_end', 'pumphouse', 'tree_round', 'tree_tall', 'dam_spillway_bay', 'dam_gravity_block'];
const BAY = { pitch: 18, height: 25, end: 30 };     // metres, as built in Blender
const BARRAGE_HEIGHT_M = { min: 15, max: 35 };       // structure height above the bed, from the bank heights
const TREE_M = 14, HOUSE_M = { w: 14, d: 10, h: 7 };
const PUMP_M = 1;                                    // the pump-house model is already in metres
const BOOST = { dam: 0.006, across: 0.012, pump: 0.05, tree: 0.0035, house: 0.003 };   // wanted size as a share of camera distance
const BOOST_MIN = { across: 2.5, dam: 1.5 };      // barrages and dams are at least this much thicker than real, so they read close up
const BOOST_MAX = { dam: 5, across: 14, pump: 100, tree: 40, house: 40 };
const LANDMARK = { share: 0.08, max: 10, damMax: 3 };   // a work is drawn at least this share of the camera distance long, up to max times real (long dams less, so they stay on the block)
const DAM_TOP_M = 8, DAM_SLOPE = 2.5;
const DAM_NOMINAL_M = 52, SPILL_PITCH_M = 18, GRAVITY_PITCH_M = 20;   // dam models: crest road top, bay and block pitch
const DAM_HEIGHT_M = { min: 12, max: 60 };
const WORK_MAX_SCENE_M = 2000;  // works follow the terrain's exaggeration so crests meet the banks; this only reins in extreme sliders
const workScale = (heightM, exag) => Math.min(exag, WORK_MAX_SCENE_M / heightM);
const BUILDING_VERTICAL = 1.5;                       // the city's heights are mostly estimates; a little lift helps them read
const COLOURS = { earth: '#b9c49a', riprap: '#cfcabe', road: '#9a958b', ghost: '#8b5e3c', house: '#d8cdb8', building: ['#efe9dc', '#d9ccb4', '#bfae92'] };

// One clock for everything that moves (ribbon flow, water sheets, foam, lake ripples). The page advances uTime
// while Flow is on; the motion is illustrative, not a live reading of any gate or pump.
export const FX = { uTime: { value: 0 } };

// Water pouring through barrage gates and down dam spillways, drawn in the model's own metres so it shares the
// bays' instance matrices: a sheet from the gate sill down the downstream face, then a foam apron on the river.
const SHEET_VERT = `varying vec2 vUv;
  void main() { vUv = uv; gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0); }`;
const sheetMaterial = () => new THREE.ShaderMaterial({
  uniforms: { uTime: FX.uTime }, vertexShader: SHEET_VERT, transparent: true, depthWrite: false, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
  fragmentShader: `varying vec2 vUv; uniform float uTime;
    float hash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
    void main() {
      float lane = floor(vUv.x * 16.0);
      float s = fract(vUv.y * 3.0 - uTime * (1.1 + 0.5 * hash(lane)) + hash(lane + 7.0));
      float streak = smoothstep(0.0, 0.18, s) * (1.0 - smoothstep(0.18, 0.8, s));
      vec3 c = mix(vec3(0.38, 0.62, 0.84), vec3(0.94, 0.97, 1.0), clamp(0.25 + 0.6 * streak + 0.35 * vUv.y, 0.0, 1.0));
      gl_FragColor = vec4(c, 0.9);
    }`,
});
const foamMaterial = () => new THREE.ShaderMaterial({
  uniforms: { uTime: FX.uTime }, vertexShader: SHEET_VERT, transparent: true, depthWrite: false, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
  fragmentShader: `varying vec2 vUv; uniform float uTime;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
    void main() {
      vec2 p = vec2(vUv.x * 10.0, vUv.y * 7.0 - uTime * 0.9);
      float n = 0.6 * noise(p) + 0.4 * noise(p * 2.3 + 3.1);
      float fade = 1.0 - smoothstep(0.15, 1.0, vUv.y);
      gl_FragColor = vec4(vec3(0.96, 0.98, 1.0), smoothstep(0.35, 0.75, n) * fade * 0.85);
    }`,
});
// A quad from (x0..x1) at (y0, z0) to (y1, z1), uv.y running with the flow.
function quad(x0, x1, y0, z0, y1, z1) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([x0, y0, z0, x1, y0, z0, x0, y1, z1, x1, y1, z1], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  g.setIndex([0, 2, 1, 1, 2, 3]);
  return g;
}
function modelBox(name) {
  const box = new THREE.Box3();
  for (const { geometry } of partsOf(name)) { geometry.computeBoundingBox(); box.union(geometry.boundingBox); }
  return box;
}
// Sheet and foam parts for a gated model: the sheet starts at share `sill` of the depth and `top` of the height.
function waterParts(name, { sill, top }) {
  const b = modelBox(name), W = b.max.x - b.min.x, D = b.max.z - b.min.z, H = b.max.y - b.min.y;
  const x0 = b.min.x + W * 0.17, x1 = b.max.x - W * 0.04;
  return [{ geometry: quad(x0, x1, b.min.y + H * top, b.min.z + D * sill, b.min.y + H * 0.03, b.max.z), material: sheetMaterial() },
          { geometry: quad(b.min.x, b.max.x, b.min.y + H * 0.035, b.max.z, b.min.y + H * 0.035, b.max.z + D * 1.6), material: foamMaterial() }];
}
const WATER_PARTS = { barrage_bay: { sill: 0.45, top: 0.36 }, dam_spillway_bay: { sill: 0.4, top: 0.8 } };
// A working pump house, in the model's metres (blender/diorama_assets.py): churning water in the forebay on -Z where
// the pumps draw, a boiling surface in the delivery cistern on +Z, and the outfall running on into the canal.
function pumpWaterParts() {
  const flat = (x, z0, z1, y) => quad(-x, x, y, z0, y, z1);
  return [{ geometry: flat(50, -60, -21, 0.6), material: foamMaterial() },
          { geometry: flat(41, 72, 93, 29.4), material: foamMaterial() },
          { geometry: quad(-14, 14, 29.0, 95, 24.5, 150), material: sheetMaterial() }];
}

const models = {};
export async function loadModels() {
  const loader = new GLTFLoader();
  await Promise.all(MODEL_NAMES.map(async (name) => {
    try {
      const gltf = await loader.loadAsync(`models/${name}.glb`);
      gltf.scene.updateMatrixWorld(true);
      const parts = [];
      gltf.scene.traverse((o) => {
        if (!o.isMesh) return;
        // loaded once and shared by every rebuild: the page must not dispose these with an old scene
        const geometry = o.geometry.clone().applyMatrix4(o.matrixWorld);
        geometry.userData.shared = o.material.userData.shared = true;
        parts.push({ geometry, material: o.material });
      });
      models[name] = parts;
    } catch (error) {
      console.warn(`model ${name} not loaded, using a box`, error);
      models[name] = null;
    }
  }));
}

function fallbackParts(name) {
  const mat = (c) => new THREE.MeshStandardMaterial({ color: c, flatShading: true });
  const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);
  switch (name) {
    case 'barrage_bay': return [{ geometry: box(3, 25, 30, 1.5, 12.5, 5), material: mat('#c9c5bc') },
                                { geometry: box(15, 16, 1, 9, 8, -6), material: mat('#3f6f8f') },
                                { geometry: box(18, 2, 8, 9, 24, 0), material: mat('#9a958b') }];
    case 'barrage_end': return [{ geometry: box(30, 25, 30, 15, 12.5, 5), material: mat('#c9c5bc') }];
    case 'dam_spillway_bay': return [{ geometry: box(18, 50, 30, 9, 25, 15), material: mat('#c9c5bc') }];
    case 'dam_gravity_block': return [{ geometry: box(20, 52, 30, 10, 26, 15), material: mat('#b9b1a3') }];
    case 'pumphouse': return [{ geometry: box(120, 30, 40, 0, 15, 0), material: mat('#e7e1d6') }];
    case 'tree_tall': return [{ geometry: new THREE.ConeGeometry(0.22, 1, 5).translate(0, 0.5, 0), material: mat('#3f6b35') }];
    default: return [{ geometry: new THREE.ConeGeometry(0.35, 0.9, 6).translate(0, 0.55, 0), material: mat('#4f7a3a') }];
  }
}
const partsOf = (name) => models[name] ?? fallbackParts(name);

// One InstancedMesh per model part, all sharing the same instance matrices.
function instanced(name, count, { shadow = true, opacity = 1, water = false } = {}) {
  const group = new THREE.Group();
  for (const { geometry, material } of partsOf(name)) {
    const m = opacity < 1 ? Object.assign(material.clone(), { transparent: true, opacity }) : material;
    if (m !== material) m.userData.shared = false;
    const mesh = new THREE.InstancedMesh(geometry, m, count);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  if (water && WATER_PARTS[name]) {
    for (const { geometry, material } of waterParts(name, WATER_PARTS[name])) {
      const mesh = new THREE.InstancedMesh(geometry, material, count);
      mesh.renderOrder = 8;
      mesh.raycast = () => {};     // the water is not something to point at; the bay under it is
      group.add(mesh);
    }
  }
  group.userData.setMatrix = (i, matrix) => group.children.forEach((mesh) => mesh.setMatrixAt(i, matrix));
  group.userData.commit = () => group.children.forEach((mesh) => { mesh.instanceMatrix.needsUpdate = true; mesh.computeBoundingSphere(); });
  return group;
}

const m4 = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const pivot = new THREE.Matrix4(), pivotScale = new THREE.Matrix4();
const landmark = (distKm, sizeKm, max = LANDMARK.max) => Math.min(max, Math.max(1, distKm * LANDMARK.share / Math.max(sizeKm, 0.05)));
// Scale a composed matrix by L about (cx, cy, cz): a work grows from its own footprint on the ground.
function lift(matrix, cx, cy, cz, L) {
  if (L === 1) return matrix;
  pivot.makeTranslation(-cx, -cy, -cz).premultiply(pivotScale.makeScale(L, L, L));
  pivot.premultiply(pivotScale.makeTranslation(cx, cy, cz));
  return matrix.premultiply(pivot);
}
function compose(x, y, z, angle, sx, sy, sz) {
  quat.setFromAxisAngle(UP, angle);
  return m4.compose(pos.set(x, y, z), quat, scl.set(sx, sy, sz));
}

// ctx: { region, vectors, ground(xKm, zKm) -> metres or NaN, yOf(metres) -> scene y, exag, buildings: Int16Array | null }
export function buildObjects(ctx) {
  const group = new THREE.Group(), pickables = new THREE.Group(), scaled = [];
  group.add(pickables);
  const { vectors, ground, yOf, exag } = ctx;
  const km = (m) => m / 1000;

  // ---- barrages ----
  for (const b of vectors.barrages) {
    const [x0, z0, x1, z1] = b.p.map(km);
    const length = Math.hypot(x1 - x0, z1 - z0), dx = (x1 - x0) / length, dz = (z1 - z0) / length;
    const angle = Math.atan2(-dz, dx);
    const samples = Array.from({ length: 25 }, (_, i) => ground(x0 + (x1 - x0) * i / 24, z0 + (z1 - z0) * i / 24)).filter(Number.isFinite);
    if (!samples.length) continue;
    const bed = Math.min(...samples);
    const banks = [samples[0], samples[samples.length - 1]];
    const heightM = Math.min(BARRAGE_HEIGHT_M.max, Math.max(BARRAGE_HEIGHT_M.min, Math.min(...banks) - bed));
    const sy = heightM / BAY.height * workScale(heightM, exag) / 1000;   // model metres -> scene km
    const info = { title: b.n, lines: [b.st === 'free flow' ? 'gates kept open (free flow) since 2023: NDSA found it unsafe to hold water until rehabilitated' : null,
                                       b.gates ? `${b.gates} gates${b.est ? ' (estimated from length)' : ''}, ${(b.len / 1000).toFixed(2)} km` : `${(b.len / 1000).toFixed(2)} km, no published gate design`,
                                       b.st, `drawn ${Math.round(heightM)} m high (from the bank heights, approximate)`].filter(Boolean) };
    const y = yOf(bed), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    if (b.gates > 0) {
      const pitch = length / b.gates;
      const bays = instanced('barrage_bay', b.gates, { opacity: b.st === 'proposed' ? 0.45 : 1, water: b.st === 'operational' });
      const ends = instanced('barrage_end', 2);
      bays.userData.info = ends.userData.info = info;
      pickables.add(bays, ends);
      scaled.push({ kind: 'across', update: (boost, dist) => {
        const L = landmark(dist, length);
        for (let i = 0; i < b.gates; i++) {
          bays.userData.setMatrix(i, lift(compose(x0 + dx * pitch * i, y, z0 + dz * pitch * i, angle, pitch / BAY.pitch, sy, boost / 1000), cx, y, cz, L));
        }
        ends.userData.setMatrix(0, lift(compose(x0, y, z0, angle + Math.PI, 1 / 1000, sy, boost / 1000), cx, y, cz, L));
        ends.userData.setMatrix(1, lift(compose(x1, y, z1, angle, 1 / 1000, sy, boost / 1000), cx, y, cz, L));
        bays.userData.commit(); ends.userData.commit();
      } });
    } else {
      const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0.5, 0),
                                  new THREE.MeshStandardMaterial({ color: COLOURS.ghost, transparent: true, opacity: 0.4 }));
      wall.userData.info = info;
      pickables.add(wall);
      scaled.push({ kind: 'across', update: (boost, dist) => {
        wall.matrixAutoUpdate = false;
        wall.matrix.copy(lift(compose(x0, y, z0, angle, length, heightM * workScale(heightM, exag) / 1000, 30 * boost / 1000), cx, y, cz, landmark(dist, length)));
      } });
    }
  }

  // ---- dams: a gated spillway on the river, masonry blocks or an earth embankment on the flanks ----
  const earthMat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, side: THREE.DoubleSide });
  const earthColours = { wet: new THREE.Color(COLOURS.riprap), top: new THREE.Color(COLOURS.road), dry: new THREE.Color(COLOURS.earth) };
  for (const d of vectors.dams3d) {
    const toKm = (p) => { const pts = []; for (let i = 0; i < p.length; i += 2) pts.push([km(p[i]), km(p[i + 1])]); return pts; };
    const spill = d.spill ? toKm(d.spill) : null;
    const flanks = d.flanks.map(toKm);
    const axis = spill ?? flanks.flat();
    const grounds = axis.map(([x, z]) => ground(x, z)).filter(Number.isFinite);
    const all = [...(spill ?? []), ...flanks.flat()].map(([x, z]) => ground(x, z)).filter(Number.isFinite);
    if (!grounds.length || !all.length) continue;
    const bed = Math.min(...grounds);
    const heightM = d.h ?? Math.min(DAM_HEIGHT_M.max, Math.max(DAM_HEIGHT_M.min, Math.max(...all) - bed));
    const vs = workScale(heightM, exag), yTop = yOf(bed) + heightM * vs / 1000;
    const opacity = d.st === 'proposed' ? 0.45 : 1;
    const pts = [...(spill ?? []), ...flanks.flat()], xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cz = (Math.min(...zs) + Math.max(...zs)) / 2, cy = yOf(bed);
    const sizeKm = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs));
    const info = { title: d.n, lines: [
      `${d.masonry ? 'masonry gravity dam' : 'earth dam with a masonry spillway'}, ${(d.len / 1000).toFixed(2)} km long (${d.len_src})`,
      d.h ? `${d.h} m high` : `height ${Math.round(heightM)} m from the bank heights (approximate)`,
      d.gates ? `${d.gates} spillway gates${d.gates_est ? ' (estimated)' : ''}` : 'no gated spillway drawn', d.st] };

    if (spill && d.gates > 0) {
      const [[x0, z0], [x1, z1]] = [spill[0], spill[spill.length - 1]];
      const length = Math.hypot(x1 - x0, z1 - z0), angle = Math.atan2(-(z1 - z0), x1 - x0);
      const pitch = length / d.gates, ux = (x1 - x0) / length, uz = (z1 - z0) / length;
      const sy = heightM / DAM_NOMINAL_M * vs / 1000;
      const bays = instanced('dam_spillway_bay', d.gates, { opacity, water: d.st === 'operational' });
      bays.userData.info = info;
      pickables.add(bays);
      scaled.push({ kind: 'dam', update: (boost, dist) => {
        const L = landmark(dist, sizeKm, LANDMARK.damMax);
        for (let i = 0; i < d.gates; i++) bays.userData.setMatrix(i, lift(compose(x0 + ux * pitch * i, yOf(bed), z0 + uz * pitch * i, angle, pitch / SPILL_PITCH_M, sy, boost / 1000), cx, cy, cz, L));
        bays.userData.commit();
      } });
    }

    if (d.masonry) {
      const segments = flanks.flatMap((pts) => pts.slice(1).map((p, i) => [pts[i], p]));
      if (!segments.length) continue;
      const blocks = instanced('dam_gravity_block', segments.length, { opacity });
      blocks.userData.info = info;
      pickables.add(blocks);
      scaled.push({ kind: 'dam', update: (boost, dist) => {
        const L = landmark(dist, sizeKm, LANDMARK.damMax);
        segments.forEach(([[ax, az], [bx, bz]], i) => {
          const g = Math.min(...[ground(ax, az), ground(bx, bz)].filter(Number.isFinite));
          const base = Math.min(yOf(Number.isFinite(g) ? g : bed), yTop - 0.002), len = Math.hypot(bx - ax, bz - az);
          blocks.userData.setMatrix(i, lift(compose(ax, base, az, Math.atan2(-(bz - az), bx - ax), len / GRAVITY_PITCH_M,
                                                    (yTop - base) / DAM_NOMINAL_M, boost / 1000), cx, cy, cz, L));
        });
        blocks.userData.commit();
      } });
      continue;
    }

    // Earth embankment: stone-pitched upstream face, road on the crest, grassed downstream face.
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), opacity < 1 ? Object.assign(earthMat.clone(), { transparent: true, opacity }) : earthMat);
    mesh.castShadow = true;
    mesh.userData.info = info;
    pickables.add(mesh);
    // The build turns each dam axis so that downstream lies on the bays' +z side (d.side says from what evidence), so
    // the stone face goes on the other side. Without evidence, upstream is the side with the higher ground a few
    // hundred metres out (the DEM records the reservoir's surface there). +1: the normal (nx, nz) points upstream.
    const upstreamSign = flanks.map((pts) => {
      if (d.side && d.side !== 'unknown') return -1;
      let sum = 0;
      pts.forEach(([x, z], i) => {
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, nz = (b[0] - a[0]) / len;
        const l = ground(x + nx * 0.4, z + nz * 0.4), r = ground(x - nx * 0.4, z - nz * 0.4);
        if (Number.isFinite(l) && Number.isFinite(r)) sum += l - r;
      });
      return sum >= 0 ? 1 : -1;
    });
    scaled.push({ kind: 'dam', update: (boost, dist) => {
      const p = [], c = [], L = landmark(dist, sizeKm, LANDMARK.damMax);
      const at = ([x, y, z]) => [cx + (x - cx) * L, cy + (y - cy) * L, cz + (z - cz) * L];
      for (const [f, pts] of flanks.entries()) {
        const sign = upstreamSign[f];
        const ring = pts.map(([x, z], i) => {
          const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -sign * (b[1] - a[1]) / len, nz = sign * (b[0] - a[0]) / len;
          const gy = Math.min(yOf(Number.isFinite(ground(x, z)) ? ground(x, z) : bed), yTop);
          const rise = (yTop - gy) * 1000 / vs;   // real metres of embankment above the ground here
          const top = km(DAM_TOP_M / 2) * boost, base = km(DAM_TOP_M / 2 + DAM_SLOPE * rise) * boost;
          return { tl: [x + nx * top, yTop, z + nz * top], tr: [x - nx * top, yTop, z - nz * top],
                   bl: [x + nx * base, gy, z + nz * base], br: [x - nx * base, gy, z - nz * base] };
        });
        for (let i = 1; i < ring.length; i++) {
          const a = ring[i - 1], b = ring[i];
          for (const [u, v, colour] of [['tl', 'tr', earthColours.top], ['bl', 'tl', earthColours.wet], ['tr', 'br', earthColours.dry]]) {
            for (const corner of [a[u], b[u], a[v], a[v], b[u], b[v]]) p.push(...at(corner));
            for (let k = 0; k < 6; k++) c.push(colour.r, colour.g, colour.b);
          }
        }
      }
      mesh.geometry.dispose();
      mesh.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(p, 3))
        .setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
      mesh.geometry.computeVertexNormals();
    } });
  }

  // ---- pump houses, facing along their lift link ----
  if (vectors.pumps.length) {
    const pumps = instanced('pumphouse', vectors.pumps.length);
    pumps.userData.infoOf = (i) => {
      const p = vectors.pumps[i];
      return { title: p.n, lines: [p.s, p.note, p.st === 'idle' ? 'idle since Oct 2023 (Link I barrages in free flow, NDSA)' : p.st, p.pw].filter(Boolean) };
    };
    pickables.add(pumps);
    const working = vectors.pumps.filter((p) => p.st === 'operational');
    const churn = new THREE.Group();
    for (const { geometry, material } of pumpWaterParts()) {
      const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, working.length));
      mesh.count = working.length;
      mesh.renderOrder = 8;
      mesh.raycast = () => {};
      churn.add(mesh);
    }
    group.add(churn);
    scaled.push({ kind: 'pump', update: (boost) => {
      let w = 0;
      vectors.pumps.forEach((p, i) => {
        const x = km(p.x), z = km(p.y), g = ground(x, z);
        const heading = Math.atan2(Math.cos(p.a ?? 0), Math.sin(p.a ?? 0));
        const s = PUMP_M * boost / 1000;
        const matrix = compose(x, yOf(Number.isFinite(g) ? g : ctx.region.min), z, heading, s, s, s);
        pumps.userData.setMatrix(i, matrix);
        if (p.st === 'operational') { const k = w++; churn.children.forEach((mesh) => mesh.setMatrixAt(k, matrix)); }
      });
      pumps.userData.commit();
      churn.children.forEach((mesh) => { mesh.instanceMatrix.needsUpdate = true; mesh.computeBoundingSphere(); });
    } });
  }

  // ---- trees (WorldCover tree cells) ----
  const treeCount = vectors.trees.length / 2;
  if (treeCount) {
    const kinds = [instanced('tree_round', Math.ceil(treeCount / 2)), instanced('tree_tall', Math.floor(treeCount / 2))];
    kinds.forEach((k) => group.add(k));
    const spots = [];
    for (let i = 0; i < treeCount; i++) {
      const x = km(vectors.trees[i * 2]), z = km(vectors.trees[i * 2 + 1]), g = ground(x, z);
      spots.push([x, Number.isFinite(g) ? yOf(g) : NaN, z, 0.75 + ((i * 7919) % 100) / 200, (i * 2.399) % (Math.PI * 2)]);
    }
    scaled.push({ kind: 'tree', update: (boost) => {
      const counters = [0, 0];
      spots.forEach(([x, y, z, size, turn], i) => {
        const k = i % 2, s = TREE_M * size * boost / 1000;
        kinds[k].userData.setMatrix(counters[k]++, Number.isFinite(y) ? compose(x, y, z, turn, s, s, s) : compose(0, -1e3, 0, 0, 0, 0, 0));
      });
      kinds.forEach((k) => k.userData.commit());
    } });
  }

  // ---- village and town houses (WorldCover built-up cells), clusters of three ----
  const builtCount = vectors.built.length / 2;
  if (builtCount) {
    const houses = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0),
                                           new THREE.MeshStandardMaterial({ color: COLOURS.house, flatShading: true }), builtCount * 3);
    houses.castShadow = true;
    group.add(houses);
    scaled.push({ kind: 'house', update: (boost) => {
      for (let i = 0; i < builtCount; i++) {
        const x = km(vectors.built[i * 2]), z = km(vectors.built[i * 2 + 1]), g = ground(x, z);
        for (let j = 0; j < 3; j++) {
          const s = boost / 1000, ox = (j - 1) * HOUSE_M.w * 1.6 * s, oz = ((i + j) % 2) * HOUSE_M.d * 1.4 * s;
          houses.setMatrixAt(i * 3 + j, Number.isFinite(g)
            ? compose(x + ox, yOf(g), z + oz, (i % 4) * 0.4, HOUSE_M.w * s, HOUSE_M.h * (1 + (j % 2) * 0.5) * s, HOUSE_M.d * s)
            : compose(0, -1e3, 0, 0, 0, 0, 0));
        }
      }
      houses.instanceMatrix.needsUpdate = true;
      houses.computeBoundingSphere();
    } });
  }

  // ---- the one city drawn building by building (Overture footprints as oriented boxes) ----
  if (ctx.buildings) {
    const b = ctx.buildings, count = b.length / 6;
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0),
                                         new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.9 }), count);
    mesh.receiveShadow = true;
    const ramp = COLOURS.building.map((c) => new THREE.Color(c)), colour = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const [cx, cz, len, wid, milli, dm] = b.subarray(i * 6, i * 6 + 6);
      const x = km(cx), z = km(cz), g = ground(x, z), h = dm / 10;
      mesh.setMatrixAt(i, Number.isFinite(g)
        ? compose(x, yOf(g), z, -milli / 1000, km(Math.max(len, 4)), km(h * BUILDING_VERTICAL), km(Math.max(wid, 4)))
        : compose(0, -1e3, 0, 0, 0, 0, 0));
      const t = Math.min(1, h / 25);
      mesh.setColorAt(i, colour.copy(ramp[0]).lerp(ramp[t < 0.5 ? 1 : 2], t < 0.5 ? t * 2 : (t - 0.5) * 2));
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  }

  let lastBoost = {};
  function update(cameraDistanceKm) {
    let changed = false;
    for (const s of scaled) {
      const real = { dam: 0.04, across: 0.03, pump: 0.12, tree: TREE_M / 1000, house: HOUSE_M.w / 1000 }[s.kind];
      const boost = Math.min(BOOST_MAX[s.kind], Math.max(BOOST_MIN[s.kind] ?? 1, cameraDistanceKm * BOOST[s.kind] / real));
      const key = s.kind + scaled.indexOf(s), prev = lastBoost[key];
      const works = s.kind === 'dam' || s.kind === 'across';   // their landmark scale follows the distance itself
      if (prev && Math.abs(boost / prev.boost - 1) < 0.08 && (!works || Math.abs(cameraDistanceKm / prev.dist - 1) < 0.08)) continue;
      lastBoost[key] = { boost, dist: cameraDistanceKm };
      s.update(boost, cameraDistanceKm);
      changed = true;
    }
    return changed;   // the caller redraws the shadow map when something was resized
  }
  return { group, pickables, update };
}
