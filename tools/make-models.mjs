// Generates low-poly, real-size glTF (GLB) models into public/models/.
//   node tools/make-models.mjs
//
// Conventions: 1 unit = 1 m. glTF is Y-up; models face +X (forward), so in
// Cesium a heading of (compassBearing - 90°) points the nose along the bearing.
// Left side is -Z. Each model = one vertex-coloured primitive + one emissive
// primitive (lights), i.e. two draw calls per instance.
import { mkdirSync, writeFileSync } from 'node:fs';

const hex = (h) => [1, 3, 5].map((i) => (parseInt(h.slice(i, i + 2), 16) / 255) ** 2.2); // sRGB -> linear

class MeshBuilder {
  constructor() { this.pos = []; this.nrm = []; this.col = []; this.idx = []; }
  // Flat-shaded polygon (convex, ordered); winding fixed so the normal points away from `inside`.
  // `color` is one [r,g,b(,a)] or one per point (vertex alpha for see-through meshes like wakes).
  face(pts, color, inside) {
    let n = norm(cross(sub(pts[1], pts[0]), sub(pts[2], pts[0])));
    const c = pts.reduce((a, p) => add(a, p), [0, 0, 0]).map((v) => v / pts.length);
    if (inside && dot(n, sub(c, inside)) < 0) { pts = [...pts].reverse(); n = n.map((v) => -v); }
    const base = this.pos.length / 3;
    pts.forEach((p, i) => { const c = Array.isArray(color[0]) ? color[i] : color; this.pos.push(...p); this.nrm.push(...n); this.col.push(c[0], c[1], c[2], c[3] ?? 1); });
    for (let i = 1; i < pts.length - 1; i++) this.idx.push(base, base + i, base + i + 1);
  }
  // 8 corners: bottom ring 0..3, top ring 4..7 (same order)
  hexa(c, color) {
    const ctr = c.reduce((a, p) => add(a, p), [0, 0, 0]).map((v) => v / 8);
    const F = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
    for (const f of F) this.face(f.map((i) => c[i]), color, ctr);
  }
  box([x0, y0, z0], [x1, y1, z1], color) {
    this.hexa([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1],
      [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], color);
  }
  // Flat slab from a quad outline in XZ, centred at height y with thickness t
  slab(quadXZ, y, t, color) {
    const lo = quadXZ.map(([x, z]) => [x, y - t / 2, z]);
    const hi = quadXZ.map(([x, z]) => [x, y + t / 2, z]);
    this.hexa([...lo, ...hi], color);
  }
  // Fin: outline in XY (4 pts), thickness t along Z
  fin(quadXY, t, color) {
    const a = quadXY.map(([x, y]) => [x, y, -t / 2]);
    const b = quadXY.map(([x, y]) => [x, y, t / 2]);
    this.hexa([...a, ...b], color);
  }
  // Tube along X through sections [{x, r, y, z?, ry?}] with `sides` facets, capped.
  loft(sections, sides, color, axisZ = 0) {
    const ring = (s) => Array.from({ length: sides }, (_, i) => {
      const a = (i / sides) * Math.PI * 2 + Math.PI / sides;
      return [s.x, s.y + Math.sin(a) * (s.ry ?? s.r), (s.z ?? axisZ) + Math.cos(a) * s.r];
    });
    const rings = sections.map(ring);
    for (let k = 0; k < rings.length - 1; k++) {
      const inside = [(sections[k].x + sections[k + 1].x) / 2, (sections[k].y + sections[k + 1].y) / 2, sections[k].z ?? axisZ];
      for (let i = 0; i < sides; i++) {
        const j = (i + 1) % sides;
        this.face([rings[k][i], rings[k][j], rings[k + 1][j], rings[k + 1][i]], color, inside);
      }
    }
    const capIn = (s, d) => [s.x + d, s.y, s.z ?? axisZ];
    this.face(rings[0], color, capIn(sections[0], 1));
    this.face(rings.at(-1), color, capIn(sections.at(-1), -1));
  }
}
const sub = (a, b) => a.map((v, i) => v - b[i]);
const add = (a, b) => a.map((v, i) => v + b[i]);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };

function writeGlb(file, body, lights, opts = {}) {
  const prims = [];
  const views = [];
  const accessors = [];
  const chunks = [];
  let offset = 0;
  const pushView = (typed, target) => {
    const buf = Buffer.from(typed.buffer);
    const pad = (4 - (buf.length % 4)) % 4;
    views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length, target });
    chunks.push(buf, Buffer.alloc(pad));
    offset += buf.length + pad;
    return views.length - 1;
  };
  const addMesh = (m, material) => {
    if (!m.idx.length) return;
    const pos = new Float32Array(m.pos);
    const min = [0, 1, 2].map((k) => Math.min(...m.pos.filter((_, i) => i % 3 === k)));
    const max = [0, 1, 2].map((k) => Math.max(...m.pos.filter((_, i) => i % 3 === k)));
    const n = pos.length / 3;
    accessors.push({ bufferView: pushView(pos, 34962), componentType: 5126, count: n, type: 'VEC3', min, max });
    accessors.push({ bufferView: pushView(new Float32Array(m.nrm), 34962), componentType: 5126, count: n, type: 'VEC3' });
    accessors.push({ bufferView: pushView(new Float32Array(m.col), 34962), componentType: 5126, count: n, type: 'VEC4' });
    accessors.push({ bufferView: pushView(new Uint16Array(m.idx), 34963), componentType: 5123, count: m.idx.length, type: 'SCALAR' });
    const a = accessors.length - 4;
    prims.push({ attributes: { POSITION: a, NORMAL: a + 1, COLOR_0: a + 2 }, indices: a + 3, material });
  };
  addMesh(body, 0);
  addMesh(lights, 1);
  const json = {
    asset: { version: '2.0', generator: 'helsinki-live-3d make-models' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: prims }],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0.1, roughnessFactor: 0.55 },
        ...(opts.blend ? { alphaMode: 'BLEND', doubleSided: true } : {}), ...(opts.unlit ? { extensions: { KHR_materials_unlit: {} } } : {}) },
      { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, emissiveFactor: [1, 1, 1] },
    ],
    buffers: [{ byteLength: offset }], bufferViews: views, accessors,
    ...(opts.unlit ? { extensionsUsed: ['KHR_materials_unlit'] } : {}),
  };
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const bin = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('glTF', 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(js.length, 0); jh.write('JSON', 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.write('BIN\0', 4);
  writeFileSync(file, Buffer.concat([header, jh, js, bh, bin]));
  console.log(file, (body.idx.length + lights.idx.length) / 3, 'tris');
}

/* ---------------- Bus: 12.0 × 2.55 × 3.2 m, HSL blue ---------------- */
function bus() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  const BLUE = hex('#007AC9'), GLASS = hex('#16202b'), ROOF = hex('#c9d3dd'), TYRE = hex('#111111'), SKIRT = hex('#0b4f80');
  const hl = 6, hw = 1.275;
  b.box([-hl, 0.3, -hw], [hl, 0.75, hw], SKIRT); // lower skirt
  b.box([-hl, 0.75, -hw], [hl, 3.0, hw], BLUE); // body
  b.box([-5.75, 1.25, -hw - 0.01], [5.4, 2.6, hw + 0.01], GLASS); // side windows
  b.box([5.4, 1.0, -hw + 0.08], [hl + 0.02, 2.75, hw - 0.08], GLASS); // windscreen
  b.box([-hl - 0.02, 1.6, -hw + 0.25], [-5.9, 2.6, hw - 0.25], GLASS); // rear window
  b.box([-3.4, 3.0, -0.95], [1.4, 3.28, 0.95], ROOF); // roof HVAC pod
  for (const x of [3.95, -3.2]) for (const z of [hw - 0.32, -hw + 0.02])
    b.box([x - 0.5, 0, z], [x + 0.5, 0.95, z + 0.3], TYRE);
  L.box([hl - 0.02, 2.72, -0.85], [hl + 0.04, 2.95, 0.85], hex('#ffb000')); // destination sign
  for (const z of [-1.05, 0.8]) L.box([hl - 0.02, 0.55, z], [hl + 0.04, 0.72, z + 0.25], hex('#fff6dd')); // headlights
  for (const z of [-1.1, 0.85]) L.box([-hl - 0.04, 0.6, z], [-hl + 0.02, 0.9, z + 0.25], hex('#ff2020')); // tail lights
  writeGlb('public/models/bus.glb', b, L);
}

/* ---------------- Airliner: A320-class, 37.6 m long, 35.8 m span ---------------- */
function airliner() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  const WHITE = hex('#eef1f4'), WING = hex('#aeb6c0'), ENG = hex('#8d96a1'), TAIL = hex('#ffd84d'), BELLY = hex('#c5ccd4');
  const R = 1.98;
  b.loft([
    { x: 18.8, r: 0.15, y: 0.2 }, { x: 18.0, r: 0.9, y: 0.05 }, { x: 16.6, r: 1.6, y: 0 },
    { x: 14.5, r: R, y: 0 }, { x: -9.5, r: R, y: 0 }, { x: -14.5, r: 1.35, y: 0.55 },
    { x: -18.8, r: 0.35, y: 1.3 },
  ], 10, WHITE);
  // cockpit windows
  b.slab([[17.25, -0.9], [16.2, -1.35], [16.2, 1.35], [17.25, 0.9]], 0.95, 0.5, hex('#1a2230'));
  // main wings (low-mounted, swept), each side
  for (const s of [1, -1]) {
    b.slab([[3.5, s * 1.8], [-3.6, s * 1.8], [-7.8, s * 17.9], [-6.2, s * 17.9]].map(([x, z]) => [x, z]), -1.25, 0.45, WING);
    b.slab([[-11.8, s * 0.8], [-15.6, s * 0.8], [-17.9, s * 6.2], [-16.4, s * 6.2]], 0.9, 0.25, WING); // stabiliser
    b.loft([{ x: 3.6, r: 0.95, y: -2.0, z: s * 5.7 }, { x: 0.6, r: 1.05, y: -2.0, z: s * 5.7 },
      { x: -0.9, r: 0.6, y: -2.0, z: s * 5.7 }], 10, ENG);
    b.box([-0.5, -1.55, s * 5.7 - 0.12], [2.2, -1.1, s * 5.7 + 0.12], WING); // pylon
    b.box([-6.7, 0.4, s * 17.9 - (s > 0 ? 0 : 0.12)], [-6.2, 2.6, s * 17.9 + (s > 0 ? 0.12 : 0)], WING); // winglet
  }
  b.fin([[-10.8, 1.6], [-16.9, 1.6], [-18.9, 7.4], [-16.6, 7.4]], 0.32, TAIL); // vertical tail
  b.slab([[10, -1.2], [-8, -1.2], [-8, 1.2], [10, 1.2]], -1.85, 0.3, BELLY); // belly fairing
  // nav lights: red = left (-Z), green = right (+Z), white tail + red beacon
  L.box([-7.1, -1.3, -18.05], [-6.6, -0.95, -17.75], hex('#ff2020'));
  L.box([-7.1, -1.3, 17.75], [-6.6, -0.95, 18.05], hex('#20ff40'));
  L.box([-19.0, 1.15, -0.2], [-18.7, 1.45, 0.2], hex('#ffffff'));
  L.box([-1, 2.0, -0.25], [-0.4, 2.25, 0.25], hex('#ff2020'));
  writeGlb('public/models/airliner.glb', b, L);
}

/* ---------------- Rail cars (placed one per section along the track) ----------------
 * cab: windscreen + lights at +X. Rear sections reuse the cab model rotated 180°.
 * len is the body length; the client spaces sections by `pitch` (len + gap). */
function railCar({ file, len, w, h, floor, body, upper, roofColor, cab, panto }) {
  const b = new MeshBuilder(), L = new MeshBuilder();
  const hl = len / 2, hw = w / 2, GLASS = hex('#16202b');
  if (floor > 0.6) { // high-floor rail car: underframe and bogies below the body
    b.box([-hl + 0.8, 0.45, -hw + 0.25], [hl - 0.8, floor, hw - 0.25], hex('#2b3036'));
    for (const x of [-hl + 3.2, hl - 3.2]) b.box([x - 1.4, 0.05, -hw + 0.35], [x + 1.4, 0.75, hw - 0.35], hex('#1d2126'));
  }
  b.box([-hl, floor, -hw], [hl, floor + 0.9, hw], body); // lower body
  b.box([-hl, floor + 0.9, -hw], [hl, h - 0.35, hw], upper); // upper body
  b.box([-hl + 0.3, h - 0.35, -hw + 0.15], [hl - 0.3, h, hw - 0.15], roofColor); // roof
  // side window band, broken by door bays
  const doors = Math.max(1, Math.round(len / 7));
  for (let k = 0; k < doors; k++) {
    const x0 = -hl + 0.6 + (k * (len - 1.2)) / doors, x1 = x0 + (len - 1.2) / doors - 1.4;
    b.box([x0, floor + 1.0, -hw - 0.01], [x1, h - 0.7, hw + 0.01], GLASS);
    b.box([x1 + 0.1, floor + 0.05, -hw - 0.012], [x1 + 1.3, h - 0.65, hw + 0.012], hex('#2a3440')); // doors
  }
  if (cab) {
    b.box([hl - 0.05, floor + 1.0, -hw + 0.15], [hl + 0.02, h - 0.55, hw - 0.15], GLASS); // windscreen
    L.box([hl, h - 0.55, -0.7], [hl + 0.04, h - 0.38, 0.7], hex('#ffb000')); // destination
    for (const z of [-hw + 0.2, hw - 0.55]) L.box([hl, floor + 0.35, z], [hl + 0.04, floor + 0.55, z + 0.35], hex('#fff6dd'));
  }
  if (panto) {
    b.box([-1.2, h, -0.08], [1.2, h + 0.08, 0.08], hex('#30343a'));
    b.box([-0.2, h + 0.08, -0.6], [0.2, h + 0.7, 0.6], hex('#30343a'));
  }
  writeGlb(`public/models/${file}.glb`, b, L);
}


/* ---------------- Ships ----------------
 * Waterline at y = 0 (the hull continues ~draft below it, hidden by the sea surface), centre of the
 * hull at x = 0, bow at +X. Each model is built at a nominal length; the client scales it uniformly to
 * the AIS-reported length (beam follows the model's proportions). */
// Hull with a raked, tapering bow and a transom stern: split into a parallel mid-body and a bow taper.
function hull(b, { len, beam, draft, deck, bowLen, lower, upper, stripeY }) {
  const hl = len / 2, hw = beam / 2, xb = hl - bowLen;
  const sec = (x, w, yb, yt) => [[x, yb, -w], [x, yb, w], [x, yt, w], [x, yt, -w]];
  const piece = (y0, y1, col) => {
    // mid-body
    b.box([-hl, y0, -hw], [xb, y1, hw], col);
    // bow taper: full beam at xb, a narrow stem at the bow; the keel line rises towards the stem (raked bow)
    const rise = (y) => (y <= 0 ? bowLen * 0.25 : 0);
    const stemW = Math.max(0.15, beam * 0.04);
    const a = sec(xb, hw, y0, y1), z = sec(hl - rise(y0), stemW, y0, y1);
    b.hexa([a[0], a[1], z[1], z[0], a[3], a[2], z[2], z[3]], col);
  };
  piece(-draft, stripeY, lower);
  piece(stripeY, deck, upper);
}
// Rows of dark windows on both sides of a block.
function windows(b, x0, x1, y, hw, h = 0.9, color = hex('#1a2431')) {
  b.box([x0, y, -hw - 0.03], [x1, y + h, hw + 0.03], color);
}
function navLights(L, { bowX, mastX, mastY, hw, sternX }) {
  L.box([bowX - 1, mastY * 0.55, -hw - 0.1], [bowX - 0.4, mastY * 0.55 + 0.4, -hw + 0.1], hex('#ff2020')); // port (left)
  L.box([bowX - 1, mastY * 0.55, hw - 0.1], [bowX - 0.4, mastY * 0.55 + 0.4, hw + 0.1], hex('#20ff40'));  // starboard
  L.box([mastX - 0.25, mastY, -0.25], [mastX + 0.25, mastY + 0.5, 0.25], hex('#ffffff'));           // masthead
  L.box([sternX - 0.1, mastY * 0.4, -0.2], [sternX + 0.3, mastY * 0.4 + 0.4, 0.2], hex('#ffffff')); // stern
}

// Large ro-pax / cruise ferry (Tallinn, Stockholm, Travemünde lines): 100 m nominal, 17 m beam.
function shipPassenger() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  const WHITE = hex('#f1f3f4'), NAVY = hex('#1d2d5a'), DECK = hex('#c9ced3'), FUNNEL = hex('#c8102e');
  hull(b, { len: 100, beam: 17, draft: 5, deck: 7, bowLen: 18, lower: NAVY, upper: WHITE, stripeY: 2.2 });
  const tiers = [[-46, 36, 7, 10.2, 8.3], [-44, 33, 10.2, 13.4, 8.2], [-40, 29, 13.4, 16.6, 7.9], [-30, 24, 16.6, 19.6, 7.2]];
  for (const [x0, x1, y0, y1, hw] of tiers) {
    b.box([x0, y0, -hw], [x1, y1, hw], WHITE);
    windows(b, x0 + 1, x1 - 1, y0 + 1.1, hw, 1.2);
  }
  b.box([16, 19.6, -8.4], [24, 22, 8.4], WHITE); // bridge with wings
  b.box([23.9, 20.2, -8.2], [24.05, 21.5, 8.2], hex('#101820')); // bridge windows
  b.box([-24, 19.6, -2.8], [-16, 27, 2.8], FUNNEL); // funnel
  b.box([-24.1, 25.6, -2.9], [-15.9, 27.1, 2.9], hex('#111111'));
  for (const z of [-1, 1]) for (let x = -34; x <= 18; x += 7.5) b.box([x, 11, z * 8.3 - 1.2], [x + 6, 13, z * 8.3 + 1.2], hex('#ff7a00')); // lifeboats
  b.box([-49, 7, -8.4], [-46, 7.3, 8.4], DECK);
  b.box([20, 22, -0.25], [20.5, 28, 0.25], hex('#9aa3ab')); // mast
  navLights(L, { bowX: 24, mastX: 20.25, mastY: 28, hw: 8.4, sternX: -50 });
  writeGlb('public/models/ship-passenger.glb', b, L);
}
// Small passenger ferry / waterbus (Suomenlinna, island routes): 40 m nominal, 9 m beam.
function shipFerry() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  const WHITE = hex('#f2f4f5'), BLUE = hex('#00599c'), GLASS = hex('#1a2431');
  hull(b, { len: 40, beam: 9, draft: 2.2, deck: 2.4, bowLen: 7, lower: BLUE, upper: WHITE, stripeY: 1.1 });
  b.box([-15, 2.4, -4.2], [11, 5.0, 4.2], WHITE); // saloon
  windows(b, -14, 10, 3.2, 4.2, 1.3, GLASS);
  b.box([-6, 5.0, -3.6], [9, 7.4, 3.6], WHITE); // upper deck cabin + bridge
  windows(b, -5, 8, 5.7, 3.6, 1.1, GLASS);
  b.box([8.9, 5.6, -3.4], [9.05, 6.9, 3.4], GLASS);
  b.box([-16, 5.0, -4.3], [-6, 6.1, -4.1], hex('#cfd5da')); b.box([-16, 5.0, 4.1], [-6, 6.1, 4.3], hex('#cfd5da')); // rails
  b.box([2, 7.4, -0.15], [2.3, 11, 0.15], hex('#9aa3ab'));
  navLights(L, { bowX: 9, mastX: 2.15, mastY: 11, hw: 4.3, sternX: -20 });
  writeGlb('public/models/ship-ferry.glb', b, L);
}
// Container / general cargo: 100 m nominal, 16 m beam, accommodation aft.
function shipCargo() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  hull(b, { len: 100, beam: 16, draft: 6, deck: 6, bowLen: 16, lower: hex('#7a1f1f'), upper: hex('#1f3550'), stripeY: 1.5 });
  b.box([-46, 6, -7.6], [-36, 19, 7.6], hex('#eef0f0')); // accommodation block
  windows(b, -45.5, -36.5, 9, 7.6, 1, hex('#1a2431')); windows(b, -45.5, -36.5, 12.5, 7.6, 1, hex('#1a2431'));
  b.box([-42, 19, -8.6], [-36, 21, 8.6], hex('#eef0f0')); // bridge
  b.box([-36.1, 19.4, -8.4], [-35.95, 20.6, 8.4], hex('#101820'));
  b.box([-49, 6, -2], [-46, 16, 2], hex('#2b2b2b')); // funnel
  const COLS = ['#b5322b', '#1f5f9f', '#2f7d4f', '#d9a21b', '#6b6f75', '#e46b1f', '#264653', '#8e9aa6'].map(hex);
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let x = -33; x < 33; x += 6.6) {
    const tiers = 2 + Math.floor(rnd() * 3);
    for (let row = -2; row <= 2; row++) for (let t = 0; t < tiers; t++)
      b.box([x, 6 + t * 2.6, row * 2.6 - 1.25], [x + 6.1, 6 + t * 2.6 + 2.5, row * 2.6 + 1.25], COLS[Math.floor(rnd() * COLS.length)]);
  }
  b.box([40, 6, -6], [44, 8.5, 6], hex('#1f3550')); // forecastle
  b.box([-39.2, 21, -0.2], [-38.8, 27, 0.2], hex('#9aa3ab'));
  navLights(L, { bowX: 50, mastX: -39, mastY: 27, hw: 8, sternX: -50 });
  writeGlb('public/models/ship-cargo.glb', b, L);
}
// Tanker: 100 m nominal, 17 m beam, flat deck with pipework, accommodation aft.
function shipTanker() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  hull(b, { len: 100, beam: 17, draft: 7, deck: 5, bowLen: 15, lower: hex('#7a1f1f'), upper: hex('#22262b'), stripeY: 1.2 });
  b.box([-45, 5, -8.2], [42, 5.15, 8.2], hex('#5f6b4f')); // deck paint
  for (const z of [-1.5, -0.5, 0.5, 1.5]) b.box([-32, 5.15, z - 0.2], [36, 5.55, z + 0.2], hex('#c9c2a6')); // pipes
  b.box([-1, 5.15, -7], [1, 6.4, 7], hex('#c9c2a6')); // manifold
  b.box([-47, 5, -8], [-37, 16, 8], hex('#f0f0ee'));
  windows(b, -46.5, -37.5, 8, 8, 1); windows(b, -46.5, -37.5, 11.5, 8, 1);
  b.box([-43, 16, -8.8], [-37, 18, 8.8], hex('#f0f0ee'));
  b.box([-37.1, 16.4, -8.6], [-36.95, 17.6, 8.6], hex('#101820'));
  b.box([-49.5, 5, -1.8], [-46.5, 15, 1.8], hex('#c8102e'));
  navLights(L, { bowX: 50, mastX: -40, mastY: 24, hw: 8.5, sternX: -50 });
  b.box([-40.2, 18, -0.2], [-39.8, 24, 0.2], hex('#9aa3ab'));
  writeGlb('public/models/ship-tanker.glb', b, L);
}
// Tug / workboat / pilot / icebreaker-tender: 30 m nominal, 10 m beam, wheelhouse forward.
function shipTug() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  hull(b, { len: 30, beam: 10, draft: 3, deck: 2.6, bowLen: 6, lower: hex('#5a1a1a'), upper: hex('#c0392b'), stripeY: 0.6 });
  b.box([-15.2, 0.2, -5.15], [9, 1.2, 5.15], hex('#1b1b1b')); // fendering
  b.box([-2, 2.6, -3.8], [7, 5.2, 3.8], hex('#f2f2f2'));
  b.box([0, 5.2, -3.2], [6, 7.6, 3.2], hex('#f2f2f2')); // wheelhouse
  b.box([5.95, 5.6, -3.0], [6.1, 7.2, 3.0], hex('#101820')); windows(b, 0.5, 5.5, 5.8, 3.2, 1.1, hex('#101820'));
  b.box([-4, 2.6, -0.9], [-2, 8.5, 0.9], hex('#1b1b1b')); // funnel
  b.box([2.8, 7.6, -0.15], [3.2, 11, 0.15], hex('#9aa3ab'));
  navLights(L, { bowX: 13, mastX: 3, mastY: 11, hw: 5.1, sternX: -15 });
  writeGlb('public/models/ship-tug.glb', b, L);
}
// Motor boat (pleasure / high-speed / fishing): 12 m nominal, 3.8 m beam.
function boatMotor() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  hull(b, { len: 12, beam: 3.8, draft: 0.7, deck: 1.1, bowLen: 4, lower: hex('#1d2d5a'), upper: hex('#f4f4f2'), stripeY: 0.35 });
  b.box([-3, 1.1, -1.5], [2.2, 2.3, 1.5], hex('#f4f4f2'));
  b.box([2.1, 1.3, -1.4], [2.25, 2.1, 1.4], hex('#1a2431')); windows(b, -2.5, 1.8, 1.4, 1.5, 0.6);
  b.box([-6, 1.1, -1.85], [-3, 1.3, 1.85], hex('#b08a5a')); // teak deck
  navLights(L, { bowX: 5.5, mastX: 0, mastY: 3.2, hw: 1.9, sternX: -6 });
  b.box([-0.08, 2.3, -0.08], [0.08, 3.2, 0.08], hex('#9aa3ab'));
  writeGlb('public/models/boat-motor.glb', b, L);
}
// Sailing yacht: 12 m nominal, 3.8 m beam, 16 m mast, mainsail + jib.
function boatSail() {
  const b = new MeshBuilder(), L = new MeshBuilder();
  hull(b, { len: 12, beam: 3.8, draft: 0.8, deck: 1.0, bowLen: 4.5, lower: hex('#2a2a2a'), upper: hex('#f4f4f2'), stripeY: 0.3 });
  b.box([-2, 1.0, -1.2], [1.5, 1.6, 1.2], hex('#f4f4f2')); // coachroof
  b.box([0.3, 1.0, -0.1], [0.5, 17, 0.1], hex('#c9ced3')); // mast
  b.box([-4.5, 2.4, -0.06], [0.4, 2.55, 0.06], hex('#c9ced3')); // boom
  const SAIL = hex('#f7f5ee');
  b.face([[0.25, 2.6, 0], [-4.4, 2.6, 0], [0.25, 16.6, 0]], SAIL); b.face([[0.25, 16.6, 0], [-4.4, 2.6, 0], [0.25, 2.6, 0]], SAIL); // main
  b.face([[0.6, 15.5, 0], [0.6, 1.4, 0], [5.6, 1.4, 0]], SAIL); b.face([[5.6, 1.4, 0], [0.6, 1.4, 0], [0.6, 15.5, 0]], SAIL); // jib
  navLights(L, { bowX: 6, mastX: 0.4, mastY: 17, hw: 1.9, sternX: -6 });
  writeGlb('public/models/boat-sail.glb', b, L);
}
// Wake: unit length, apex (stern) at x = 0 trailing along -X. Arms at the Kelvin angle (19.5°) and a
// central propeller wash, fading out along the length. Scaled uniformly, so the angle stays right.
function wake() {
  const b = new MeshBuilder();
  const W = hex('#f4fbff'), y = 0.0, T = Math.tan((19.47 * Math.PI) / 180);
  const c = (a) => [W[0], W[1], W[2], a];
  for (const s of [1, -1]) {
    // arm: a thin band just inside the cusp line, brightest at the apex
    b.face([[0, y, 0], [-1, y, s * T], [-1, y, s * T * 0.86]], [c(0.55), c(0), c(0)]);
    // faint turbulence filling the inside of the V
    b.face([[0, y, 0], [-0.7, y, s * T * 0.6], [-0.7, y, 0]], [c(0.18), c(0), c(0)]);
  }
  // propeller wash: a widening white strip straight behind the stern
  b.face([[0, y, -0.03], [0, y, 0.03], [-0.55, y, 0.07], [-0.55, y, -0.07]], [c(0.75), c(0.75), c(0), c(0)]);
  writeGlb('public/models/wake.glb', b, new MeshBuilder(), { blend: true, unlit: true });
}

mkdirSync('public/models', { recursive: true });
bus();
airliner();
// Helsinki Artic-style tram: 3 sections ≈ 27.6 m, HSL green
const TRAM = { len: 9.0, w: 2.4, h: 3.7, floor: 0.3, body: hex('#00985F'), upper: hex('#e9eef0'), roofColor: hex('#b9c1c6') };
railCar({ ...TRAM, file: 'tram-cab', cab: true });
railCar({ ...TRAM, file: 'tram-mid', panto: true });
// Metro: 4 cars ≈ 90 m, Helsinki orange (3.2 m wide stock)
const METRO = { len: 22.0, w: 3.2, h: 3.75, floor: 0.4, body: hex('#FF6319'), upper: hex('#d8dde2'), roofColor: hex('#9aa3ab') };
railCar({ ...METRO, file: 'metro-cab', cab: true });
railCar({ ...METRO, file: 'metro-mid' });

// Mainline / commuter train car, 25 m: generic (white, grey band) and SBB (red lower body, white upper)
const TRAIN = { len: 25.0, w: 2.9, h: 4.25, floor: 1.1, body: hex('#3d4650'), upper: hex('#e8ecef'), roofColor: hex('#a3abb3') };
railCar({ ...TRAIN, file: 'train-cab', cab: true });
railCar({ ...TRAIN, file: 'train-mid', panto: true });
const SBB = { ...TRAIN, body: hex('#d5001c'), upper: hex('#f2f2f0') };
railCar({ ...SBB, file: 'sbb-cab', cab: true });
railCar({ ...SBB, file: 'sbb-mid', panto: true });
shipPassenger();
shipFerry();
shipCargo();
shipTanker();
shipTug();
boatMotor();
boatSail();
wake();
