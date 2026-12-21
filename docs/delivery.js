// Delivery Visualizer: a 3-D view of release points.
//
// Coordinates follow Statcast, in feet, from the catcher's view:
//   x = release_pos_x (negative = third-base side, where right-handers release)
//   y = release_pos_z (height above the ground)
//   depth = 60.5 - extension (feet from the plate; the rubber is 60.5 ft out)
// In the scene, +X is the catcher's right, +Y is up, and the pitcher is at -Z.

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const RUBBER_DIST = 60.5;
const MOUND_TOP = 10 / 12;          // the mound peaks 10 inches above the plate
const PLATE_TO_MOUND_CENTER = 59;   // feet

const PITCHER_COLORS = ["#c23a43", "#2f6db5", "#e08a1e", "#7a5aa6", "#1f9c9a", "#8c6a4a"];
const MAX_PITCHERS = PITCHER_COLORS.length;

const PITCH_NAME = {
  FF: "Four-seamer", SI: "Sinker", FC: "Cutter", CH: "Changeup", FS: "Splitter", FO: "Forkball",
  CU: "Curveball", KC: "Knuckle curve", CS: "Slow curve", SL: "Slider", ST: "Sweeper", SV: "Slurve",
};
const PITCH_COLOR = {
  FF: "#c23a43", SI: "#dd8a2a", FC: "#7a5aa6", CH: "#3f9b5f", FS: "#1f9c9a", FO: "#2d6f8e",
  CU: "#2f6db5", KC: "#4b4fb0", CS: "#6f86b8", SL: "#b8860b", ST: "#c0509a", SV: "#8c6a4a",
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const state = {
  data: null,
  selected: [],            // [{ id, color }]
  seasons: new Set(),
  split: false,
  connect: true,
  labels: true,
  zone: true,
  cloud: true,
  cloudHand: "all",
  avg: false,              // league-average release point(s)
  avatarId: "auto",        // "auto" = first pitcher, "none", or a player id
  hot: null,               // key of the dot being hovered
  hotKeys: new Set(),      // every dot currently highlighted (one, or a whole season)
  points: [],              // dots currently drawn
  avgPoints: [],           // league-average markers currently drawn
};
window.dvState = state;
// Test/debug hook: where a dot sits on screen, in client pixels.
state.screenOf = (key) => {
  const m = dotMeshes.find((d) => d.userData.key === key);
  if (!m) return null;
  const v = m.position.clone().project(camera), r = canvas.getBoundingClientRect();
  return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
};

// --------------------------------------------------------------------------
// Names
// --------------------------------------------------------------------------

function displayName(raw) {
  // Stored as "Last, First"
  if (!raw) return "";
  const i = raw.indexOf(",");
  return i < 0 ? raw : `${raw.slice(i + 1).trim()} ${raw.slice(0, i).trim()}`;
}
function lastName(raw) { return raw && raw.includes(",") ? raw.slice(0, raw.indexOf(",")).trim() : raw; }
function fold(s) { return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }

// --------------------------------------------------------------------------
// Scene
// --------------------------------------------------------------------------

const wrap = $("dv-wrap");
const canvas = $("dv-canvas");
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
} catch (err) {
  console.error(err);
  const m = $("dv-msg");
  m.hidden = false;
  m.textContent = "Your browser couldn't start WebGL, which the 3-D view needs.";
}

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xf7f9f7);
const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 400);
const TARGET = new THREE.Vector3(0, 4.3, -54.2);

let controls;
if (renderer) {
  controls = new OrbitControls(camera, canvas);
  controls.target.copy(TARGET);
  controls.enableDamping = false;
  controls.minDistance = 3;
  controls.maxDistance = 90;
  controls.maxPolarAngle = Math.PI * 0.495; // stay above the ground
  controls.addEventListener("change", () => requestRender());
}

scene.add(new THREE.HemisphereLight(0xffffff, 0xb9c7bd, 0.95));
const sun = new THREE.DirectionalLight(0xffffff, 0.55);
sun.position.set(-10, 25, -30);
scene.add(sun);

const world = (x, y, extension) => new THREE.Vector3(x, y, -(RUBBER_DIST - extension));

function buildField() {
  const g = new THREE.Group();

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(120, 140), new THREE.MeshLambertMaterial({ color: 0xdbe7dc }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(0, 0, -45);
  g.add(ground);

  const grid = new THREE.GridHelper(100, 50, 0xb7c9ba, 0xcbd9ce);
  grid.position.set(0, 0.01, -45);
  grid.material.opacity = 0.55;
  grid.material.transparent = true;
  g.add(grid);

  // Mound: 18 ft across, 10 inches high.
  const mound = new THREE.Mesh(
    new THREE.CylinderGeometry(9, 9.6, MOUND_TOP, 48),
    new THREE.MeshLambertMaterial({ color: 0xcdb99a })
  );
  mound.position.set(0, MOUND_TOP / 2, -PLATE_TO_MOUND_CENTER);
  g.add(mound);

  // Rubber
  const rubber = new THREE.Mesh(new THREE.BoxGeometry(2, 0.16, 0.5), new THREE.MeshLambertMaterial({ color: 0xffffff }));
  rubber.position.set(0, MOUND_TOP + 0.08, -RUBBER_DIST);
  g.add(rubber);

  // Home plate (17 in wide, point toward the catcher)
  const s = new THREE.Shape();
  const hw = 8.5 / 12, side = 8.5 / 12, tip = 8.5 / 12 + 0.0;
  s.moveTo(-hw, 0); s.lineTo(hw, 0); s.lineTo(hw, -side); s.lineTo(0, -side - tip); s.lineTo(-hw, -side); s.closePath();
  const plate = new THREE.Mesh(new THREE.ShapeGeometry(s), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }));
  plate.rotation.x = -Math.PI / 2;
  plate.position.set(0, 0.03, 0);
  g.add(plate);

  // Batter's boxes, drawn faintly, so the plate reads as a plate
  const boxMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 });
  [-1, 1].forEach((sgn) => {
    const pts = [[0.9, -3], [0.9 + 4, -3], [0.9 + 4, 3], [0.9, 3], [0.9, -3]].map(([x, z]) => new THREE.Vector3(sgn * x, 0.02, z));
    g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), boxMat));
  });

  return g;
}
scene.add(buildField());

// Strike zone: an average zone (17 in wide, 1.5-3.5 ft), shown as a frame at the front of the plate.
const zoneGroup = new THREE.Group();
{
  const w = 17 / 12, bottom = 1.5, top = 3.5;
  const pts = [[-w / 2, bottom], [w / 2, bottom], [w / 2, top], [-w / 2, top], [-w / 2, bottom]].map(([x, y]) => new THREE.Vector3(x, y, -0.7));
  zoneGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0x14532d })));
}
scene.add(zoneGroup);

// Height ruler beside the release area
function textSprite(text, { color = "#5b636b", size = 44, bold = false } = {}) {
  const c = document.createElement("canvas");
  c.width = 256; c.height = 96;
  const ctx = c.getContext("2d");
  ctx.font = `${bold ? "700" : "500"} ${size}px "IBM Plex Sans", Arial, sans-serif`;
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 128, 48);
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  spr.scale.set(1.3, 0.49, 1);
  return spr;
}
{
  const ruler = new THREE.Group();
  const rx = 4.6, rz = -54.2;
  const mat = new THREE.LineBasicMaterial({ color: 0x8a948c });
  ruler.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(rx, 0, rz), new THREE.Vector3(rx, 8, rz)]), mat));
  for (let h = 0; h <= 8; h++) {
    ruler.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(rx - 0.18, h, rz), new THREE.Vector3(rx + 0.18, h, rz)]), mat));
    const t = textSprite(`${h} ft`);
    t.position.set(rx + 0.9, h, rz);
    ruler.add(t);
  }
  scene.add(ruler);
  const lbl = textSprite("Rubber", { size: 40 });
  lbl.position.set(-3.4, MOUND_TOP + 0.5, -RUBBER_DIST);
  scene.add(lbl);
  const pl = textSprite("Home plate", { size: 40 });
  pl.position.set(0, 0.7, 0.4);
  scene.add(pl);
}

// Groups rebuilt on every change
const cloudGroup = new THREE.Group();
const dotGroup = new THREE.Group();
const avatarGroup = new THREE.Group();
scene.add(cloudGroup, dotGroup, avatarGroup);

// --------------------------------------------------------------------------
// Rendering plumbing
// --------------------------------------------------------------------------

let renderQueued = false;
function requestRender() {
  if (renderQueued || !renderer) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; draw(); });
}

function resize() {
  if (!renderer) return;
  const w = wrap.clientWidth, h = wrap.clientHeight;
  if (!w || !h) return;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  requestRender();
}
new ResizeObserver(resize).observe(wrap);

const labelLayer = $("dv-labels-layer");
const _v = new THREE.Vector3();
function draw() {
  if (!renderer) return;
  renderer.render(scene, camera);
  // HTML labels follow their dots
  const w = wrap.clientWidth, h = wrap.clientHeight;
  labelLayer.querySelectorAll(".dv-dot-label").forEach((el) => {
    _v.set(+el.dataset.x, +el.dataset.y, +el.dataset.z).project(camera);
    const visible = _v.z < 1 && _v.z > -1;
    el.style.display = visible ? "" : "none";
    el.style.transform = `translate(${((_v.x + 1) / 2) * w + 9}px, ${((1 - _v.y) / 2) * h - 16}px)`;
  });
}

// Camera presets
const VIEWS = {
  catcher: { pos: [3.4, 5.9, -40.5], target: [0, 4.1, -54.2] },
  side: { pos: [17, 5, -54.2], target: [0, 4.3, -54.2] },
  top: { pos: [0, 28, -53.6], target: [0, 1, -54.9] },
  behind: { pos: [-2.2, 6.2, -69], target: [0, 4.2, -54.2] },
};
let anim = null;
function goView(name, instant = false) {
  const v = VIEWS[name];
  if (!v || !renderer) return;
  document.querySelectorAll(".dv-views button").forEach((b) => b.classList.toggle("is-on", b.dataset.view === name));
  const toPos = new THREE.Vector3(...v.pos), toTarget = new THREE.Vector3(...v.target);
  if (instant) {
    camera.position.copy(toPos); controls.target.copy(toTarget); controls.update(); requestRender(); return;
  }
  const fromPos = camera.position.clone(), fromTarget = controls.target.clone();
  const t0 = performance.now(), dur = 650;
  const id = (anim = Symbol());
  const step = (now) => {
    if (anim !== id) return;
    const k = Math.min(1, (now - t0) / dur), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    camera.position.lerpVectors(fromPos, toPos, e);
    controls.target.lerpVectors(fromTarget, toTarget, e);
    controls.update();
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
document.querySelectorAll(".dv-views button").forEach((b) => b.addEventListener("click", () => goView(b.dataset.view)));
if (renderer) {
  canvas.addEventListener("pointerdown", () => { anim = null; document.querySelectorAll(".dv-views button").forEach((b) => b.classList.remove("is-on")); });
}

// --------------------------------------------------------------------------
// Data -> points
// --------------------------------------------------------------------------

const armSide = (hand, x) => (hand === "R" ? -x : x); // + = toward the throwing-arm side

// League-average release point: the pitch-weighted mean of every pitcher-season, per hand,
// since a lefty's release sits on the opposite side of the rubber from a righty's.
const AVG_COLOR = "#d4a418";
const avgCache = {};
function leagueAvg(season, hand) {
  const k = `${season}-${hand}`;
  if (avgCache[k]) return avgCache[k];
  const acc = { x: 0, z: 0, e: 0, a: 0, wx: 0, we: 0, wa: 0, n: 0 };
  Object.values(state.data.pitchers).forEach((p) => {
    if (p.h !== hand) return;
    const s = p.s[String(season)];
    if (!s || s.x == null || s.z == null) return;
    const w = s.p || 1;
    acc.x += s.x * w; acc.z += s.z * w; acc.wx += w; acc.n += 1;
    if (s.e != null) { acc.e += s.e * w; acc.we += w; }
    if (s.a != null) { acc.a += s.a * w; acc.wa += w; }
  });
  avgCache[k] = acc.n ? { x: acc.x / acc.wx, z: acc.z / acc.wx, e: acc.we ? acc.e / acc.we : null, a: acc.wa ? acc.a / acc.wa : null, count: acc.n } : null;
  return avgCache[k];
}

function buildAvgPoints() {
  if (!state.avg || !state.data) return [];
  const hands = [...new Set(state.selected.map((sel) => (state.data.pitchers[sel.id] || {}).h).filter(Boolean))];
  if (!hands.length) hands.push("R", "L");
  const out = [];
  [...state.seasons].sort((a, b) => a - b).forEach((yr) => hands.sort().reverse().forEach((h) => {
    const a = leagueAvg(yr, h);
    if (a) out.push({ key: `avg-${h}-${yr}`, isAvg: true, pid: null, name: `League average ${h === "R" ? "RHP" : "LHP"}`, hand: h, season: yr, pitch: null, x: a.x, z: a.z, e: a.e, a: a.a, n: a.count, color: AVG_COLOR });
  }));
  return out;
}
const allPoints = () => state.points.concat(state.avgPoints);

function buildPoints() {
  const pts = [];
  const seasons = [...state.seasons].sort((a, b) => a - b);
  state.selected.forEach((sel) => {
    const p = state.data.pitchers[sel.id];
    if (!p) return;
    seasons.forEach((yr) => {
      const s = p.s[String(yr)];
      if (!s) return;
      if (!state.split) {
        pts.push({ key: `${sel.id}-${yr}`, pid: sel.id, name: p.n, hand: p.h, season: yr, pitch: null, x: s.x, z: s.z, e: s.e, a: s.a, n: s.p, color: sel.color });
      } else {
        Object.entries(s.t || {}).forEach(([pt, v]) => {
          if (v[0] == null || v[1] == null) return;
          pts.push({ key: `${sel.id}-${yr}-${pt}`, pid: sel.id, name: p.n, hand: p.h, season: yr, pitch: pt, x: v[0], z: v[1], e: v[2] == null ? s.e : v[2], a: v[3], n: v[4], color: PITCH_COLOR[pt] || sel.color });
        });
      }
    });
  });
  return pts;
}

// --------------------------------------------------------------------------
// Drawing the dots, cloud, avatar
// --------------------------------------------------------------------------

function clearGroup(g) {
  while (g.children.length) {
    const c = g.children.pop();
    c.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
    });
  }
}

const dotGeo = new THREE.SphereGeometry(0.2, 24, 16);
let dotMeshes = [];

function drawDots() {
  wrap.classList.toggle("is-split", state.split);
  clearGroup(dotGroup);
  dotMeshes = [];
  labelLayer.innerHTML = "";
  state.points = buildPoints();

  // Older seasons fade a little so the newest dot reads first.
  const byPitcher = {};
  state.points.forEach((p) => { (byPitcher[p.pid] = byPitcher[p.pid] || new Set()).add(p.season); });

  state.points.forEach((p) => {
    const seasonsOfPitcher = [...byPitcher[p.pid]].sort((a, b) => a - b);
    const rank = seasonsOfPitcher.indexOf(p.season);
    const opacity = seasonsOfPitcher.length > 1 ? 0.5 + 0.5 * (rank / (seasonsOfPitcher.length - 1)) : 1;
    const pos = world(p.x, p.z, p.e);
    const mat = new THREE.MeshStandardMaterial({ color: p.color, roughness: 0.45, metalness: 0.05, transparent: opacity < 1, opacity });
    const m = new THREE.Mesh(dotGeo, mat);
    m.position.copy(pos);
    m.renderOrder = 5;
    m.userData = { key: p.key, baseOpacity: opacity };
    dotGroup.add(m);
    dotMeshes.push(m);

    // Drop line and a shadow ring on the mound make the depth readable.
    const floor = MOUND_TOP + 0.01;
    const lineMat = new THREE.LineBasicMaterial({ color: p.color, transparent: true, opacity: 0.45 });
    dotGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([pos, new THREE.Vector3(pos.x, floor, pos.z)]), lineMat));
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.15, 0.24, 24), new THREE.MeshBasicMaterial({ color: p.color, side: THREE.DoubleSide, transparent: true, opacity: 0.55 }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(pos.x, floor, pos.z);
    dotGroup.add(ring);

    if (state.labels) {
      const el = document.createElement("div");
      el.className = "dv-dot-label";
      el.dataset.x = pos.x; el.dataset.y = pos.y; el.dataset.z = pos.z;
      el.dataset.key = p.key;
      el.style.color = p.color;
      const last = seasonsOfPitcher[seasonsOfPitcher.length - 1] === p.season;
      el.textContent = (state.split ? `${p.pitch} ` : "") + `'${String(p.season).slice(2)}` + (last && !state.split ? ` ${lastName(p.name)}` : "");
      labelLayer.appendChild(el);
    }
  });

  // Lines connecting a pitcher's seasons, oldest to newest
  if (state.connect && !state.split) {
    state.selected.forEach((sel) => {
      const mine = state.points.filter((p) => p.pid === sel.id).sort((a, b) => a.season - b.season);
      if (mine.length < 2) return;
      const pts = mine.map((p) => world(p.x, p.z, p.e));
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: sel.color, dashSize: 0.18, gapSize: 0.12, transparent: true, opacity: 0.8 }));
      line.computeLineDistances();
      dotGroup.add(line);
    });
  }
  drawAvgMarkers();
  applyHot();
}

const avgGeo = new THREE.OctahedronGeometry(0.3, 0);
const avgEdges = new THREE.EdgesGeometry(avgGeo);
function drawAvgMarkers() {
  state.avgPoints = buildAvgPoints();
  const seasons = [...new Set(state.avgPoints.map((p) => p.season))].sort((a, b) => a - b);
  state.avgPoints.forEach((p) => {
    const rank = seasons.indexOf(p.season);
    const opacity = seasons.length > 1 ? 0.55 + 0.45 * (rank / (seasons.length - 1)) : 1;
    const pos = world(p.x, p.z, p.e == null ? 6.0 : p.e);
    const mat = new THREE.MeshStandardMaterial({ color: AVG_COLOR, roughness: 0.35, metalness: 0.2, transparent: opacity < 1, opacity });
    const m = new THREE.Mesh(avgGeo, mat);
    m.position.copy(pos);
    m.renderOrder = 6;
    m.userData = { key: p.key, baseOpacity: opacity };
    m.add(new THREE.LineSegments(avgEdges, new THREE.LineBasicMaterial({ color: 0x3b2f00 })));
    dotGroup.add(m);
    dotMeshes.push(m);
    const floor = MOUND_TOP + 0.01;
    dotGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([pos, new THREE.Vector3(pos.x, floor, pos.z)]), new THREE.LineDashedMaterial({ color: 0x8a6d00, dashSize: 0.12, gapSize: 0.1, transparent: true, opacity: 0.6 })).computeLineDistances());
    if (state.labels) {
      const el = document.createElement("div");
      el.className = "dv-dot-label dv-avg-label";
      el.dataset.x = pos.x; el.dataset.y = pos.y; el.dataset.z = pos.z; el.dataset.key = p.key;
      el.textContent = `Lg avg ${p.hand}HP '${String(p.season).slice(2)}`;
      labelLayer.appendChild(el);
    }
  });
}

function drawCloud() {
  clearGroup(cloudGroup);
  if (!state.cloud || !state.data) return;
  const seasons = [...state.seasons];
  if (!seasons.length) return;
  const pos = [];
  Object.values(state.data.pitchers).forEach((p) => {
    if (state.cloudHand !== "all" && p.h !== state.cloudHand) return;
    seasons.forEach((yr) => {
      const s = p.s[String(yr)];
      if (s && s.x != null && s.z != null && s.e != null) {
        const v = world(s.x, s.z, s.e);
        pos.push(v.x, v.y, v.z);
      }
    });
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color: 0x7e9a87, size: 0.085, sizeAttenuation: true, transparent: true, opacity: 0.4, depthWrite: false });
  cloudGroup.add(new THREE.Points(geo, mat));
  state.cloudCount = pos.length / 3;
}

// -- The silhouette -------------------------------------------------------

// Flat, unlit and opaque so overlapping limbs merge into one clean silhouette.
const AVATAR_MAT = () => new THREE.MeshBasicMaterial({ color: 0x24322a });

function limb(group, a, b, r1, r2, mat) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  if (len < 1e-4) return;
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r2, r1, len, 14), mat);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  group.add(mesh);
  [[a, r1], [b, r2]].forEach(([p, r]) => {
    const s = new THREE.Mesh(new THREE.SphereGeometry(r, 14, 10), mat);
    s.position.copy(p);
    group.add(s);
  });
}

// A stylised pitcher at the moment of release, posed so the throwing hand sits
// on the release point and the arm follows the pitcher's arm angle.
function drawAvatar() {
  clearGroup(avatarGroup);
  let pid = state.avatarId;
  if (pid === "none") return;
  if (pid === "auto") pid = state.selected[0] && state.selected[0].id;
  const p = pid && state.data.pitchers[pid];
  if (!p) return;
  const yrs = [...state.seasons].filter((y) => p.s[String(y)]).sort((a, b) => b - a);
  if (!yrs.length) return;
  const s = p.s[String(yrs[0])];
  if (s.x == null) return;

  const mat = AVATAR_MAT();
  const side = p.h === "R" ? -1 : 1;                       // toward the throwing-arm side
  const angDeg = s.a != null ? THREE.MathUtils.clamp(s.a, 0, 75) : 40;
  const ang = THREE.MathUtils.degToRad(angDeg);
  const release = world(s.x, s.z, s.e);
  const V = (x, y, z) => new THREE.Vector3(x, y, z);

  // Torso orientation comes from the arm slot, not from the release height. Every pitcher
  // leans toward the plate a little; lower slots also tip the trunk away from the throwing arm.
  const low = 1 - angDeg / 70;                              // 0 = over the top, 1 = sidearm
  const fwd = THREE.MathUtils.degToRad(22 + 8 * low);      // forward lean from vertical
  const tilt = THREE.MathUtils.degToRad(5 + 27 * Math.max(0, low)); // lean toward the glove side
  const up = V(-side * Math.sin(tilt), Math.cos(tilt) * Math.cos(fwd), Math.cos(tilt) * Math.sin(fwd)).normalize();
  const across = V(side, 0, 0);
  across.addScaledVector(up, -across.dot(up)).normalize();  // shoulder line, throwing side first

  // Throwing arm reaches the release point at near full extension.
  const ARM = 2.35, HALF_SHOULDER = 0.66, TORSO = 1.8;
  const armDir = V(side * Math.cos(ang), Math.sin(ang), 0.3).normalize();
  const shoulder = release.clone().addScaledVector(armDir, -ARM);
  const mid = shoulder.clone().addScaledVector(across, -HALF_SHOULDER);
  const shoulder2 = mid.clone().addScaledVector(across, -HALF_SHOULDER);
  const pelvis = mid.clone().addScaledVector(up, -TORSO);

  const elbow = shoulder.clone().addScaledVector(armDir, ARM * 0.48).add(V(side * 0.05, -0.22, -0.14));
  limb(avatarGroup, shoulder, elbow, 0.2, 0.17, mat);
  limb(avatarGroup, elbow, release.clone().addScaledVector(armDir, -0.1), 0.17, 0.12, mat);
  limb(avatarGroup, shoulder, shoulder2, 0.26, 0.26, mat);

  // Torso: a tapered column from the pelvis to the shoulder line, with a chest volume.
  limb(avatarGroup, mid.clone().addScaledVector(up, -0.15), pelvis, 0.5, 0.4, mat);
  const chest = new THREE.Mesh(new THREE.SphereGeometry(0.56, 16, 12), mat);
  chest.scale.set(1.0, 1.0, 0.7);
  chest.position.copy(mid).addScaledVector(up, -0.55);
  avatarGroup.add(chest);

  // Neck and head: the head stays up and looks at the plate whatever the trunk does.
  const headDir = up.clone().multiplyScalar(0.45).add(V(0, 0.55, 0)).normalize();
  const neckTop = mid.clone().addScaledVector(headDir, 0.4);
  limb(avatarGroup, mid, neckTop, 0.17, 0.15, mat);
  const head = mid.clone().addScaledVector(headDir, 0.82).add(V(0, 0, 0.12));
  const headMesh = new THREE.Mesh(new THREE.SphereGeometry(0.4, 18, 14), mat);
  headMesh.position.copy(head);
  avatarGroup.add(headMesh);
  const cap = new THREE.Mesh(new THREE.SphereGeometry(0.43, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.52), mat);
  cap.position.copy(head).add(V(0, 0.05, 0.02));
  avatarGroup.add(cap);
  const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 0.05, 14), mat);
  brim.position.copy(head).add(V(0, 0.1, 0.4));
  brim.rotation.x = Math.PI / 2 - 0.15;
  brim.scale.set(1, 1, 0.55);
  avatarGroup.add(brim);

  // Glove arm: folded in front of the chest, the way it sits at release.
  const gloveHand = mid.clone().addScaledVector(up, -1.0).add(V(-side * 0.1, 0, 0.8));
  const gElbow = shoulder2.clone().lerp(gloveHand, 0.5).add(V(-side * 0.35, -0.3, 0.05));
  limb(avatarGroup, shoulder2, gElbow, 0.19, 0.16, mat);
  limb(avatarGroup, gElbow, gloveHand, 0.16, 0.12, mat);
  const glove = new THREE.Mesh(new THREE.SphereGeometry(0.3, 14, 10), mat);
  glove.position.copy(gloveHand);
  avatarGroup.add(glove);

  // Legs: two-bone IK so knees bend naturally. The glove-side leg has landed and strides
  // toward the plate; the other trails behind and drags off the mound.
  const L1 = 1.9, L2 = 1.9;
  function leg(hip, footTarget, hint) {
    const d = footTarget.clone().sub(hip);
    const dist = THREE.MathUtils.clamp(d.length(), 0.6, (L1 + L2) * 0.998);
    const dn = d.normalize();
    const foot = hip.clone().addScaledVector(dn, dist);
    const aa = (L1 * L1 - L2 * L2 + dist * dist) / (2 * dist);
    const hh = Math.sqrt(Math.max(0, L1 * L1 - aa * aa));
    const perp = hint.clone().addScaledVector(dn, -hint.dot(dn)).normalize();
    const knee = hip.clone().addScaledVector(dn, aa).addScaledVector(perp, hh);
    limb(avatarGroup, hip, knee, 0.3, 0.22, mat);
    limb(avatarGroup, knee, foot, 0.22, 0.16, mat);
    limb(avatarGroup, foot, foot.clone().add(V(0, -0.06, 0.5)), 0.17, 0.12, mat);
  }
  const hipFront = pelvis.clone().add(V(-side * 0.34, 0, 0));
  const hipBack = pelvis.clone().add(V(side * 0.34, 0, 0));
  const hipH = pelvis.y - (MOUND_TOP + 0.12);
  const reach = Math.sqrt(Math.max(0.6, 3.6 * 3.6 - hipH * hipH));
  leg(hipFront, V(hipFront.x - side * 0.2, MOUND_TOP + 0.12, pelvis.z + reach), V(0, 0.25, 1));
  leg(hipBack, V(hipBack.x + side * 0.12, MOUND_TOP + 0.5, pelvis.z - 2.9), V(0, -0.2, 1));
}

// --------------------------------------------------------------------------
// Hover: tooltip + highlight (a hovered dot is pulled in front of everything)
// --------------------------------------------------------------------------

function applyHot() {
  dotMeshes.forEach((m) => {
    const hot = state.hotKeys.has(m.userData.key);
    m.scale.setScalar(hot ? 1.9 : 1);
    m.material.depthTest = !hot;
    m.material.opacity = hot ? 1 : m.userData.baseOpacity;
    m.material.transparent = hot || m.userData.baseOpacity < 1;
    m.renderOrder = hot ? 20 : 5;
    m.material.needsUpdate = true;
  });
  labelLayer.querySelectorAll(".dv-dot-label").forEach((el) => el.classList.toggle("is-hot", state.hotKeys.has(el.dataset.key)));
  document.querySelectorAll("#dv-table tr[data-key]").forEach((tr) => tr.classList.toggle("is-hot", state.hotKeys.has(tr.dataset.key)));
  requestRender();
}
function setHot(key) {
  if (state.hot === key && state.hotKeys.size === (key ? 1 : 0)) return;
  state.hot = key;
  state.hotKeys = new Set(key ? [key] : []);
  applyHot();
}

// Hovering a season chip highlights that season's release for every selected pitcher and
// shows their delivery numbers for it.
function hoverSeason(yr) {
  const keys = allPoints().filter((p) => p.season === yr).map((p) => p.key);
  const rows = state.selected.map((sel) => {
    const p = state.data.pitchers[sel.id], a = p && p.s[String(yr)];
    return a && a.x != null ? { key: `${sel.id}-${yr}`, name: p.n, hand: p.h, season: yr, pitch: null, x: a.x, z: a.z, e: a.e, a: a.a, n: a.p, color: sel.color } : null;
  }).filter(Boolean).concat(state.avgPoints.filter((p) => p.season === yr));
  state.hot = keys[0] || null;
  state.hotKeys = new Set(keys);
  applyHot();
  if (!rows.length) { tip.hidden = true; return; }
  tip.innerHTML = rows.map(tipHtml).join('<hr class="dv-tip-sep">');
  tip.style.left = "12px";
  tip.style.top = "52px";
  tip.hidden = false;
}
function unhoverSeason() { tip.hidden = true; setHot(null); }

const tip = $("dv-tip");
const ray = new THREE.Raycaster();
const ptr = new THREE.Vector2();
function pointToTip(ev) {
  if (!renderer) return;
  const r = canvas.getBoundingClientRect();
  ptr.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ptr, camera);
  // Hovered dots ignore depth, so test against everything and take the nearest.
  const hit = ray.intersectObjects(dotMeshes, false)[0];
  if (!hit) { tip.hidden = true; setHot(null); canvas.style.cursor = ""; return; }
  const p = allPoints().find((q) => q.key === hit.object.userData.key);
  setHot(p.key);
  canvas.style.cursor = "pointer";
  tip.hidden = false;
  tip.innerHTML = tipHtml(p);
  const wr = wrap.getBoundingClientRect();
  tip.style.left = `${Math.min(ev.clientX - wr.left + 14, wr.width - 230)}px`;
  tip.style.top = `${Math.max(8, ev.clientY - wr.top - 12)}px`;
}
if (renderer) {
  canvas.addEventListener("pointermove", pointToTip);
  canvas.addEventListener("pointerleave", () => { tip.hidden = true; setHot(null); });
}

function tipHtml(p) {
  const side = armSide(p.hand, p.x);
  const who = p.isAvg ? esc(p.name) : esc(displayName(p.name));
  return `<strong style="color:${p.isAvg ? "#8a6d00" : p.color}">${who}</strong> &middot; ${p.season}${p.pitch ? " &middot; " + esc(PITCH_NAME[p.pitch] || p.pitch) : ""}<br>` +
    `Height <b>${p.z.toFixed(2)} ft</b><br>` +
    `Side <b>${Math.abs(side).toFixed(2)} ft</b> ${side >= 0 ? "arm side" : "glove side"}<br>` +
    (p.e != null ? `Extension <b>${p.e.toFixed(2)} ft</b><br>` : "") +
    (p.a != null ? `Arm angle <b>${p.a.toFixed(1)}&deg;</b><br>` : "") +
    `<span class="dv-tip-n">${p.isAvg ? `${p.n.toLocaleString("en-US")} pitchers, pitch-weighted` : `${p.n.toLocaleString("en-US")} pitches`}</span>`;
}

// --------------------------------------------------------------------------
// Panel UI
// --------------------------------------------------------------------------

function renderSelected() {
  const ul = $("dv-selected");
  ul.innerHTML = state.selected.map((s) => {
    const p = state.data.pitchers[s.id];
    const yrs = Object.keys(p.s).map(Number).sort((a, b) => a - b);
    return `<li data-id="${s.id}"><span class="dv-swatch" style="background:${s.color}"></span>` +
      `<span class="dv-sel-name">${esc(displayName(p.n))}<em>${p.h}HP &middot; ${yrs[0]}\u2013${yrs[yrs.length - 1]}</em></span>` +
      `<a class="dv-cmp" href="compare.html?a=${s.id}&sa=${yrs[yrs.length - 1]}" title="Compare ${esc(displayName(p.n))} with another pitcher">Compare</a>` +
      `<button type="button" class="dv-x" aria-label="Remove ${esc(displayName(p.n))}">\u00d7</button></li>`;
  }).join("") || `<li class="dv-empty">No pitcher selected. Search above to add one.</li>`;
  ul.querySelectorAll(".dv-x").forEach((b) => b.addEventListener("click", () => {
    removePitcher(b.closest("li").dataset.id);
  }));

  const sel = $("dv-avatar");
  const keep = state.avatarId;
  sel.innerHTML = `<option value="auto">First pitcher</option><option value="none">No avatar</option>` +
    state.selected.map((s) => `<option value="${s.id}">${esc(displayName(state.data.pitchers[s.id].n))}</option>`).join("");
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "auto";
  state.avatarId = sel.value;
}

function renderSeasonChips() {
  const have = new Set();
  state.selected.forEach((s) => Object.keys(state.data.pitchers[s.id].s).forEach((y) => have.add(Number(y))));
  const wrapEl = $("dv-seasons");
  wrapEl.innerHTML = state.data.seasons.map((y) => {
    const on = state.seasons.has(y);
    const dis = state.selected.length && !have.has(y);
    return `<button type="button" class="pc-chip" data-season="${y}" aria-pressed="${on}"${dis ? " disabled" : ""}${y === 2020 ? ' title="Shortened season"' : ""}>${y}${y === 2020 ? "*" : ""}</button>`;
  }).join("") +
    `<button type="button" class="pc-chip pc-chip-action" data-action="recent">Last 3</button>` +
    `<button type="button" class="pc-chip pc-chip-action" data-action="all">All</button>` +
    `<button type="button" class="pc-chip pc-chip-action" data-action="none">None</button>`;
  wrapEl.querySelectorAll(".pc-chip[data-season]").forEach((b) => {
    const y = Number(b.dataset.season);
    ["mouseenter", "focus"].forEach((ev) => b.addEventListener(ev, () => hoverSeason(y)));
    ["mouseleave", "blur"].forEach((ev) => b.addEventListener(ev, unhoverSeason));
  });
  wrapEl.querySelectorAll(".pc-chip").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.season) {
      const y = Number(b.dataset.season);
      if (state.seasons.has(y)) state.seasons.delete(y); else state.seasons.add(y);
    } else if (b.dataset.action === "all") {
      state.data.seasons.forEach((y) => { if (have.has(y) || !state.selected.length) state.seasons.add(y); });
    } else if (b.dataset.action === "none") {
      state.seasons.clear();
    } else {
      state.seasons = new Set([...have].sort((a, b) => a - b).slice(-3));
    }
    refresh();
    if (b.dataset.season) hoverSeason(Number(b.dataset.season));   // the chip is rebuilt under the cursor
  }));
}

function renderLegend() {
  const el = $("dv-legend");
  if (state.split) {
    const types = [...new Set(state.points.map((p) => p.pitch))].filter(Boolean);
    el.innerHTML = types.map((t) => `<span><i style="background:${PITCH_COLOR[t] || "#666"}"></i>${esc(PITCH_NAME[t] || t)}</span>`).join("");
  } else {
    el.innerHTML = state.selected.map((s) => `<span><i style="background:${s.color}"></i>${esc(displayName(state.data.pitchers[s.id].n))}</span>`).join("");
  }
  if (state.avg && state.avgPoints.length) el.innerHTML += `<span class="dv-legend-avg"><i></i>League-average release</span>`;
  if (state.cloud && state.cloudCount) {
    el.innerHTML += `<span class="dv-legend-cloud"><i></i>League (${state.cloudCount.toLocaleString("en-US")} pitcher-seasons)</span>`;
  }
}

function renderTable() {
  const host = $("dv-table");
  if (!state.points.length) {
    host.innerHTML = state.selected.length
      ? `<p class="pc-note">Pick at least one season to see release points.</p>`
      : `<p class="pc-note">Add a pitcher to see his release points.</p>`;
    return;
  }
  const rows = state.points.slice().sort((a, b) => a.name.localeCompare(b.name) || b.season - a.season || String(a.pitch).localeCompare(String(b.pitch)));
  const missing = [];
  state.selected.forEach((s) => {
    const p = state.data.pitchers[s.id];
    const gaps = [...state.seasons].filter((y) => !p.s[String(y)]).sort();
    if (gaps.length) missing.push(`${displayName(p.n)}: no data for ${gaps.join(", ")}`);
  });
  const avgRows = state.avgPoints.slice().sort((a, b) => b.season - a.season || a.hand.localeCompare(b.hand));
  host.innerHTML = `
    <table class="dv-tbl">
      <thead><tr><th>Pitcher</th><th>Season</th>${state.split ? "<th>Pitch</th>" : ""}<th>Height (ft)</th><th>Side (ft)</th><th>Extension (ft)</th><th>Arm angle</th><th>Pitches</th></tr></thead>
      <tbody>${rows.map((p) => {
        const side = armSide(p.hand, p.x);
        return `<tr data-key="${p.key}">
          <td><span class="dv-swatch" style="background:${p.color}"></span>${esc(displayName(p.name))}</td><td>${p.season}</td>${state.split ? `<td>${esc(PITCH_NAME[p.pitch] || p.pitch)}</td>` : ""}
          <td>${p.z.toFixed(2)}</td><td>${Math.abs(side).toFixed(2)} ${side >= 0 ? "A" : "G"}</td><td>${p.e == null ? "-" : p.e.toFixed(2)}</td>
          <td>${p.a == null ? "-" : p.a.toFixed(1) + "\u00b0"}</td><td>${p.n.toLocaleString("en-US")}</td></tr>`;
      }).join("")}${avgRows.map((p) => {
        const side = armSide(p.hand, p.x);
        return `<tr class="dv-avg-row" data-key="${p.key}">
          <td><span class="dv-swatch dv-swatch-avg"></span>${esc(p.name)}</td><td>${p.season}</td>${state.split ? "<td>All</td>" : ""}
          <td>${p.z.toFixed(2)}</td><td>${Math.abs(side).toFixed(2)} ${side >= 0 ? "A" : "G"}</td><td>${p.e == null ? "-" : p.e.toFixed(2)}</td>
          <td>${p.a == null ? "-" : p.a.toFixed(1) + "\u00b0"}</td><td>${p.n.toLocaleString("en-US")} pitchers</td></tr>`;
      }).join("")}</tbody>
    </table>
    <p class="pc-note">Side: distance from the center of the rubber, A = arm side, G = glove side. Height is above the ground.${missing.length ? " " + esc(missing.join(" \u00b7 ")) + "." : ""}</p>`;
  host.querySelectorAll("tr[data-key]").forEach((tr) => {
    tr.addEventListener("mouseenter", () => setHot(tr.dataset.key));
    tr.addEventListener("mouseleave", () => setHot(null));
  });
}

function refresh() {
  renderSelected();
  renderSeasonChips();
  drawDots();
  drawCloud();
  drawAvatar();
  renderLegend();
  renderTable();
  syncUrl();
  requestRender();
}

// --------------------------------------------------------------------------
// Adding / removing pitchers, search
// --------------------------------------------------------------------------

function addPitcher(id) {
  id = String(id);
  if (!state.data.pitchers[id] || state.selected.some((s) => s.id === id)) return;
  if (state.selected.length >= MAX_PITCHERS) { flash(`You can compare up to ${MAX_PITCHERS} pitchers at once.`); return; }
  const used = new Set(state.selected.map((s) => s.color));
  const color = PITCHER_COLORS.find((c) => !used.has(c));
  state.selected.push({ id, color });
  if (!state.seasons.size) {
    const yrs = Object.keys(state.data.pitchers[id].s).map(Number).sort((a, b) => a - b);
    state.seasons = new Set(yrs.slice(-2));
  }
  refresh();
}
function removePitcher(id) {
  state.selected = state.selected.filter((s) => s.id !== id);
  if (state.avatarId === id) state.avatarId = "auto";
  refresh();
}
function flash(msg) {
  const m = $("dv-msg");
  m.hidden = false; m.textContent = msg;
  setTimeout(() => { m.hidden = true; }, 2600);
}

const searchEl = $("dv-search");
const suggest = $("dv-suggest");
let names = [];
function runSearch() {
  const q = fold(searchEl.value.replace(/,/g, " ")).split(/\s+/).filter(Boolean);
  if (!q.length) { suggest.hidden = true; return; }
  const hits = names.filter((n) => q.every((t) => n.fold.includes(t)))
    .sort((a, b) => b.last - a.last || a.label.localeCompare(b.label)).slice(0, 8);
  suggest.innerHTML = hits.map((h) => `<button type="button" data-id="${h.id}">${esc(h.label)}<em>${h.range}</em></button>`).join("") || `<div class="dv-none">No match</div>`;
  suggest.hidden = false;
  suggest.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    addPitcher(b.dataset.id);
    searchEl.value = ""; suggest.hidden = true;
  }));
}
searchEl.addEventListener("input", runSearch);
searchEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { const b = suggest.querySelector("button"); if (b) b.click(); }
  if (e.key === "Escape") suggest.hidden = true;
});
document.addEventListener("click", (e) => { if (!suggest.contains(e.target) && e.target !== searchEl) suggest.hidden = true; });

[["dv-split", "split"], ["dv-connect", "connect"], ["dv-labels", "labels"], ["dv-zone", "zone"], ["dv-cloud", "cloud"], ["dv-avg", "avg"]].forEach(([id, key]) => {
  $(id).addEventListener("change", (e) => {
    state[key] = e.target.checked;
    if (key === "zone") { zoneGroup.visible = state.zone; requestRender(); return; }
    if (key === "cloud") $("dv-cloud-opts").classList.toggle("is-off", !state.cloud);
    refresh();
  });
});
$("dv-hand").addEventListener("change", (e) => { state.cloudHand = e.target.value; drawCloud(); renderLegend(); requestRender(); });
$("dv-avatar").addEventListener("change", (e) => { state.avatarId = e.target.value; drawAvatar(); requestRender(); });

// Shareable links: ?player_id=1&player_id=2&seasons=2025,2026
function syncUrl() {
  const u = new URLSearchParams();
  state.selected.forEach((s) => u.append("player_id", s.id));
  if (state.seasons.size) u.set("seasons", [...state.seasons].sort().join(","));
  if (state.avg) u.set("avg", "1");
  const qs = u.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
}

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------

async function boot() {
  const msg = $("dv-msg");
  try {
    const resp = await fetch("delivery.json");
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    state.data = await resp.json();
  } catch (err) {
    console.error(err);
    msg.hidden = false;
    msg.textContent = "Couldn't load delivery.json. Make sure it is uploaded to the docs folder.";
    return;
  }
  names = Object.entries(state.data.pitchers).map(([id, p]) => {
    const yrs = Object.keys(p.s).map(Number).sort((a, b) => a - b);
    return { id, label: displayName(p.n), fold: fold(p.n), last: yrs[yrs.length - 1], range: `${yrs[0]}\u2013${yrs[yrs.length - 1]}` };
  });

  const params = new URLSearchParams(location.search);
  const ids = params.getAll("player_id");
  const fromUrl = (params.get("seasons") || "").split(",").map(Number).filter((y) => state.data.seasons.includes(y));
  if (fromUrl.length) state.seasons = new Set(fromUrl);
  if (params.get("avg") === "1") { state.avg = true; $("dv-avg").checked = true; }
  ids.forEach(addPitcher);
  if (!state.selected.length) addPitcher("694973");   // a sensible first view
  if (!state.selected.length) refresh();
  goView("catcher", true);
  resize();
}
boot();
