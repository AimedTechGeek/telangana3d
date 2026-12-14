// Objects that stand on the diorama's terrain: barrages bay by bay, dam embankments, pump houses, trees, villages
// and one city's buildings. Models come from blender/diorama_assets.py (web/models/*.glb); if one fails to load a
// plain box stands in. Everything that repeats is an InstancedMesh.
//
// Sizes: barrages keep their real length and gate count; their height follows the terrain's vertical exaggeration
// so they meet the (exaggerated) banks. Pump houses, trees and village houses are real size close up and grow
// with camera distance (screen boost) so they stay visible; the city's buildings are always real footprints.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const MODEL_NAMES = ['barrage_bay', 'barrage_end', 'pumphouse', 'tree_round', 'tree_tall', 'dam_spillway_bay', 'dam_gravity_block'];
const BAY = { pitch: 18, height: 25, end: 30 };     // metres, as built in Blender
const BARRAGE_HEIGHT_M = { min: 15, max: 35 };       // structure height above the bed, from the bank heights
const TREE_M = 14, HOUSE_M = { w: 14, d: 10, h: 7 };
const PUMP_M = 1;                                    // the pump-house model is already in metres
const BOOST = { dam: 0.006, across: 0.012, pump: 0.012, tree: 0.0035, house: 0.003 };   // wanted size as a share of camera distance
const BOOST_MIN = { across: 2.5, dam: 1.5 };      // barrages and dams are at least this much thicker than real, so they read close up
const BOOST_MAX = { dam: 5, across: 14, pump: 12, tree: 40, house: 40 };
const DAM_TOP_M = 8, DAM_SLOPE = 2.5;
const DAM_NOMINAL_M = 52, SPILL_PITCH_M = 18, GRAVITY_PITCH_M = 20;   // dam models: crest road top, bay and block pitch
const DAM_HEIGHT_M = { min: 12, max: 60 };
const WORK_MAX_SCENE_M = 2000;  // works follow the terrain's exaggeration so crests meet the banks; this only reins in extreme sliders
const workScale = (heightM, exag) => Math.min(exag, WORK_MAX_SCENE_M / heightM);
const BUILDING_VERTICAL = 1.5;                       // the city's heights are mostly estimates; a little lift helps them read
const COLOURS = { earth: '#cdbf96', riprap: '#c4bcae', road: '#a7a297', ghost: '#8b5e3c', house: '#d8cdb8', building: ['#efe9dc', '#d9ccb4', '#bfae92'] };

const models = {};
export async function loadModels() {
  const loader = new GLTFLoader();
  await Promise.all(MODEL_NAMES.map(async (name) => {
    try {
      const gltf = await loader.loadAsync(`models/${name}.glb`);
      gltf.scene.updateMatrixWorld(true);
      const parts = [];
      gltf.scene.traverse((o) => {
        if (o.isMesh) parts.push({ geometry: o.geometry.clone().applyMatrix4(o.matrixWorld), material: o.material });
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
function instanced(name, count, { shadow = true, opacity = 1 } = {}) {
  const group = new THREE.Group();
  for (const { geometry, material } of partsOf(name)) {
    const m = opacity < 1 ? Object.assign(material.clone(), { transparent: true, opacity }) : material;
    const mesh = new THREE.InstancedMesh(geometry, m, count);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  group.userData.setMatrix = (i, matrix) => group.children.forEach((mesh) => mesh.setMatrixAt(i, matrix));
  group.userData.commit = () => group.children.forEach((mesh) => { mesh.instanceMatrix.needsUpdate = true; mesh.computeBoundingSphere(); });
  return group;
}

const m4 = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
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
    const info = { title: b.n, lines: [b.gates ? `${b.gates} gates${b.est ? ' (estimated from length)' : ''}, ${(b.len / 1000).toFixed(2)} km` : `${(b.len / 1000).toFixed(2)} km, no published gate design`,
                                       b.st, `drawn ${Math.round(heightM)} m high (from the bank heights, approximate)`] };
    const y = yOf(bed);
    if (b.gates > 0) {
      const pitch = length / b.gates;
      const bays = instanced('barrage_bay', b.gates, { opacity: b.st === 'proposed' ? 0.45 : 1 });
      const ends = instanced('barrage_end', 2);
      bays.userData.info = ends.userData.info = info;
      pickables.add(bays, ends);
      scaled.push({ kind: 'across', update: (boost) => {
        for (let i = 0; i < b.gates; i++) {
          bays.userData.setMatrix(i, compose(x0 + dx * pitch * i, y, z0 + dz * pitch * i, angle, pitch / BAY.pitch, sy, boost / 1000));
        }
        ends.userData.setMatrix(0, compose(x0, y, z0, angle + Math.PI, 1 / 1000, sy, boost / 1000));
        ends.userData.setMatrix(1, compose(x1, y, z1, angle, 1 / 1000, sy, boost / 1000));
        bays.userData.commit(); ends.userData.commit();
      } });
    } else {
      const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0.5, 0),
                                  new THREE.MeshStandardMaterial({ color: COLOURS.ghost, transparent: true, opacity: 0.4 }));
      wall.userData.info = info;
      pickables.add(wall);
      scaled.push({ kind: 'across', update: (boost) => {
        wall.matrixAutoUpdate = false;
        wall.matrix.copy(compose(x0, y, z0, angle, length, heightM * workScale(heightM, exag) / 1000, 30 * boost / 1000));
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
    const info = { title: d.n, lines: [
      `${d.masonry ? 'masonry gravity dam' : 'earth dam with a masonry spillway'}, ${(d.len / 1000).toFixed(2)} km long (${d.len_src})`,
      d.h ? `${d.h} m high` : `height ${Math.round(heightM)} m from the bank heights (approximate)`,
      d.gates ? `${d.gates} spillway gates${d.gates_est ? ' (estimated)' : ''}` : 'no gated spillway drawn', d.st] };

    if (spill && d.gates > 0) {
      const [[x0, z0], [x1, z1]] = [spill[0], spill[spill.length - 1]];
      const length = Math.hypot(x1 - x0, z1 - z0), angle = Math.atan2(-(z1 - z0), x1 - x0);
      const pitch = length / d.gates, ux = (x1 - x0) / length, uz = (z1 - z0) / length;
      const sy = heightM / DAM_NOMINAL_M * vs / 1000;
      const bays = instanced('dam_spillway_bay', d.gates, { opacity });
      bays.userData.info = info;
      pickables.add(bays);
      scaled.push({ kind: 'dam', update: (boost) => {
        for (let i = 0; i < d.gates; i++) bays.userData.setMatrix(i, compose(x0 + ux * pitch * i, yOf(bed), z0 + uz * pitch * i, angle, pitch / SPILL_PITCH_M, sy, boost / 1000));
        bays.userData.commit();
      } });
    }

    if (d.masonry) {
      const segments = flanks.flatMap((pts) => pts.slice(1).map((p, i) => [pts[i], p]));
      if (!segments.length) continue;
      const blocks = instanced('dam_gravity_block', segments.length, { opacity });
      blocks.userData.info = info;
      pickables.add(blocks);
      scaled.push({ kind: 'dam', update: (boost) => {
        segments.forEach(([[ax, az], [bx, bz]], i) => {
          const g = Math.min(...[ground(ax, az), ground(bx, bz)].filter(Number.isFinite));
          const base = Math.min(yOf(Number.isFinite(g) ? g : bed), yTop - 0.002), len = Math.hypot(bx - ax, bz - az);
          blocks.userData.setMatrix(i, compose(ax, base, az, Math.atan2(-(bz - az), bx - ax), len / GRAVITY_PITCH_M,
                                               (yTop - base) / DAM_NOMINAL_M, boost / 1000));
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
    scaled.push({ kind: 'dam', update: (boost) => {
      const p = [], c = [];
      for (const pts of flanks) {
        const ring = pts.map(([x, z], i) => {
          const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / len, nz = (b[0] - a[0]) / len;
          const gy = Math.min(yOf(Number.isFinite(ground(x, z)) ? ground(x, z) : bed), yTop);
          const rise = (yTop - gy) * 1000 / vs;   // real metres of embankment above the ground here
          const top = km(DAM_TOP_M / 2) * boost, base = km(DAM_TOP_M / 2 + DAM_SLOPE * rise) * boost;
          return { tl: [x + nx * top, yTop, z + nz * top], tr: [x - nx * top, yTop, z - nz * top],
                   bl: [x + nx * base, gy, z + nz * base], br: [x - nx * base, gy, z - nz * base] };
        });
        for (let i = 1; i < ring.length; i++) {
          const a = ring[i - 1], b = ring[i];
          for (const [u, v, colour] of [['tl', 'tr', earthColours.top], ['bl', 'tl', earthColours.wet], ['tr', 'br', earthColours.dry]]) {
            p.push(...a[u], ...b[u], ...a[v], ...a[v], ...b[u], ...b[v]);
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
    pumps.userData.infoOf = (i) => { const p = vectors.pumps[i]; return { title: p.n, lines: [p.s, p.st, p.pw] }; };
    pickables.add(pumps);
    scaled.push({ kind: 'pump', update: (boost) => {
      vectors.pumps.forEach((p, i) => {
        const x = km(p.x), z = km(p.y), g = ground(x, z);
        const heading = Math.atan2(Math.cos(p.a ?? 0), Math.sin(p.a ?? 0));
        const s = PUMP_M * boost / 1000;
        pumps.userData.setMatrix(i, compose(x, yOf(Number.isFinite(g) ? g : ctx.region.min), z, heading, s, s, s));
      });
      pumps.userData.commit();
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
    for (const s of scaled) {
      const real = { dam: 0.04, across: 0.03, pump: 0.12, tree: TREE_M / 1000, house: HOUSE_M.w / 1000 }[s.kind];
      const boost = Math.min(BOOST_MAX[s.kind], Math.max(BOOST_MIN[s.kind] ?? 1, cameraDistanceKm * BOOST[s.kind] / real));
      const prev = lastBoost[s.kind + scaled.indexOf(s)];
      if (prev && Math.abs(boost / prev - 1) < 0.08) continue;
      lastBoost[s.kind + scaled.indexOf(s)] = boost;
      s.update(boost);
    }
  }
  return { group, pickables, update };
}
