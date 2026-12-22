/* Station 3D: a live space station for the Station view (three.js, vendored in /vendor/three).
   Hub = Duet Core; habitat ring spins with activity; one docked module per bay (model);
   drones = pods (agents) that fly to the bay they work for; the comm dish, archive, fabricator and
   memory vault light when an agent really uses the web, files, commands or memory.
   Everything is driven by /api/station data passed to update(); nothing is scripted. */
import * as THREE from '/vendor/three/three.module.js';
import { frameOk , nextFrame, cancelFrame } from './lib.js';

const TOOL_GROUPS = {
  comm: ['web_search', 'fetch_url', 'send_message'],
  archive: ['read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'artifact'],
  fab: ['run_command', 'spawn_agent'],
  vault: ['search_memory', 'save_memory'],
};

function cssColor(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  try { return new THREE.Color(v || fallback); } catch { return new THREE.Color(fallback); }
}

export function mountStation3D(host, { onBay, onPod } = {}) {
  const motion = !document.documentElement.classList.contains('no-motion');
  const pal = {
    cyan: cssColor('--cyan', '#2fe6ff'), magenta: cssColor('--magenta', '#ff4fd8'), yellow: cssColor('--yellow', '#ffc94d'),
    green: cssColor('--green', '#3dffa8'), red: cssColor('--red', '#ff5f7a'), violet: cssColor('--violet', '#9aa8ff'),
  };
  host.innerHTML = '';
  host.style.position = 'relative';
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
  renderer.setClearColor(0x03040c, 1);
  host.appendChild(renderer.domElement);
  renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;border-radius:inherit;cursor:grab';
  const labels = document.createElement('div');
  labels.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;font:600 10px var(--mono, monospace);letter-spacing:.08em';
  host.appendChild(labels);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x03040c, 0.006);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 2000);
  scene.add(new THREE.HemisphereLight(0x9fb4ff, 0x120a24, 0.9));
  const sun = new THREE.DirectionalLight(0xfff2dc, 1.6);
  sun.position.set(40, 30, 20);
  scene.add(sun);

  // ---- backdrop: stars + planet with atmosphere
  {
    const n = 2200, pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const r = 300 + Math.random() * 500, t = Math.random() * Math.PI * 2, p = Math.acos(2 * Math.random() - 1);
      pos.set([r * Math.sin(p) * Math.cos(t), r * Math.cos(p), r * Math.sin(p) * Math.sin(t)], i * 3);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0xcfd8ff, size: 1.3, sizeAttenuation: false, fog: false })));
    const planet = new THREE.Mesh(new THREE.SphereGeometry(60, 64, 48), new THREE.MeshStandardMaterial({ color: 0x3a2a8a, roughness: 0.9, emissive: 0x0c0626 }));
    planet.position.set(110, -70, -160);
    scene.add(planet);
    const atmo = new THREE.Mesh(new THREE.SphereGeometry(64, 64, 48), new THREE.MeshBasicMaterial({ color: pal.cyan, transparent: true, opacity: 0.12, side: THREE.BackSide, blending: THREE.AdditiveBlending, fog: false }));
    atmo.position.copy(planet.position);
    scene.add(atmo);
  }

  // ---- station
  const station = new THREE.Group();
  scene.add(station);
  const hull = new THREE.MeshStandardMaterial({ color: 0x8a93b8, metalness: 0.7, roughness: 0.35 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x1b2040, metalness: 0.5, roughness: 0.5 });
  const glow = (c, o = 1) => new THREE.MeshBasicMaterial({ color: c, transparent: o < 1, opacity: o });

  const core = new THREE.Mesh(new THREE.CylinderGeometry(3, 3, 16, 32), hull);
  station.add(core);
  const reactor = new THREE.Mesh(new THREE.SphereGeometry(2.6, 32, 24), glow(pal.cyan));
  station.add(reactor);
  const reactorHalo = new THREE.Mesh(new THREE.SphereGeometry(4.2, 32, 24), new THREE.MeshBasicMaterial({ color: pal.cyan, transparent: true, opacity: 0.15, blending: THREE.AdditiveBlending, depthWrite: false }));
  station.add(reactorHalo);
  // energy collar around the reactor and a faint outer orbit track (the Ultimate UI ring look)
  const collar = new THREE.Mesh(new THREE.TorusGeometry(5.2, 0.55, 16, 96), new THREE.MeshBasicMaterial({ color: 0x2aa8ff, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false }));
  collar.rotation.x = Math.PI / 2;
  station.add(collar);
  const track = new THREE.Mesh(new THREE.TorusGeometry(21, 0.08, 6, 200), new THREE.MeshBasicMaterial({ color: pal.cyan, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false }));
  track.rotation.x = Math.PI / 2;
  station.add(track);
  const ring = new THREE.Group();
  station.add(ring);
  const hab = new THREE.Mesh(new THREE.TorusGeometry(14, 1.3, 20, 128), hull);
  hab.rotation.x = Math.PI / 2; // lie flat in the spoke plane
  ring.add(hab);
  const ringLights = new THREE.Mesh(new THREE.TorusGeometry(14, 0.25, 8, 128), glow(pal.cyan));
  ringLights.rotation.x = Math.PI / 2;
  ringLights.position.y = 1.2;
  ring.add(ringLights);
  for (let i = 0; i < 4; i++) {
    const s = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 11, 12), dark);
    s.rotation.z = Math.PI / 2;
    s.position.x = 8.5;
    const arm = new THREE.Group();
    arm.rotation.y = (i / 4) * Math.PI * 2;
    arm.add(s);
    ring.add(arm);
  }

  // tool modules on the core axis
  const tools = {};
  function toolModule(key, name, y, build, color) {
    const g = new THREE.Group();
    g.position.y = y;
    build(g);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.7, 16, 12), glow(color));
    lamp.position.set(0, 0, 3.4);
    g.add(lamp);
    station.add(g);
    tools[key] = { g, lamp, color, name, heat: 0 };
  }
  toolModule('comm', 'COMM DISH · WEB', 11, (g) => {
    const dish = new THREE.Mesh(new THREE.SphereGeometry(4, 32, 16, 0, Math.PI * 2, 0, Math.PI / 3.2), new THREE.MeshStandardMaterial({ color: 0xc8d0ee, metalness: 0.6, roughness: 0.3, side: THREE.DoubleSide }));
    dish.rotation.x = Math.PI;
    dish.position.y = 3.4;
    g.add(dish);
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 3.2, 10), dark));
  }, pal.cyan);
  toolModule('archive', 'ARCHIVE · FILES', -10, (g) => g.add(new THREE.Mesh(new THREE.BoxGeometry(5, 3.6, 5), hull)), pal.violet);
  toolModule('fab', 'FABRICATOR · COMMANDS', -14.5, (g) => g.add(new THREE.Mesh(new THREE.CylinderGeometry(3.4, 2.2, 3.2, 8), dark)), pal.yellow);
  toolModule('vault', 'MEMORY VAULT', 6.5, (g) => g.add(new THREE.Mesh(new THREE.OctahedronGeometry(2.4), new THREE.MeshStandardMaterial({ color: 0x5b3bd6, metalness: 0.4, roughness: 0.2, emissive: 0x1a0c40 }))), pal.magenta);

  // ---- bays (models) and pods (agents), rebuilt when the roster changes
  const bays = new Map();
  const pods = new Map();
  const packets = [];
  const pickables = [];

  function bayModule(b, i, n) {
    const a = (i / Math.max(1, n)) * Math.PI * 2 + Math.PI / 8;
    const g = new THREE.Group();
    g.position.set(Math.cos(a) * 25, 0, Math.sin(a) * 25);
    g.lookAt(0, 0, 0);
    const body = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 2.2, 8, 24), hull);
    body.rotation.x = Math.PI / 2;
    g.add(body);
    for (const s of [-1, 1]) {
      const panel = new THREE.Mesh(new THREE.BoxGeometry(9, 0.12, 3.4), new THREE.MeshStandardMaterial({ color: 0x1d2a6e, metalness: 0.8, roughness: 0.25, emissive: 0x060c2a }));
      panel.position.set(s * 7, 0, 1.5);
      g.add(panel);
    }
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 7, 10), dark);
    arm.rotation.x = Math.PI / 2;
    arm.position.z = 7.4;
    g.add(arm);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.9, 16, 12), glow(0x444a66));
    lamp.position.set(0, 2.6, 0);
    g.add(lamp);
    const beam = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, 25)]), new THREE.LineBasicMaterial({ color: pal.cyan, transparent: true, opacity: 0 }));
    g.add(beam);
    body.userData = { kind: 'bay', id: b.id };
    pickables.push(body);
    station.add(g);
    const label = document.createElement('div');
    labels.appendChild(label);
    return { g, lamp, beam, label, id: b.id, angle: a };
  }

  function podDrone(p, i) {
    const color = new THREE.Color(cssColor(String(p.color || '').replace(/^var\((.*)\)$/, '$1') || '--violet', '#9aa8ff'));
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.OctahedronGeometry(1.1), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.6, flatShading: true, metalness: 0.3, roughness: 0.4 }));
    g.add(body);
    const trail = new THREE.Mesh(new THREE.ConeGeometry(0.35, 2.4, 8), glow(color, 0.5));
    trail.rotation.x = Math.PI / 2;
    trail.position.z = 1.6;
    g.add(trail);
    body.userData = { kind: 'pod', id: p.id };
    pickables.push(body);
    station.add(g);
    const label = document.createElement('div');
    labels.appendChild(label);
    return { g, body, label, id: p.id, phase: i * 1.7, target: new THREE.Vector3(), pos: new THREE.Vector3(0, -6 - i * 1.5, 0), busy: false, color };
  }

  let rosterKey = '';
  let activity = 0;
  let data = null;

  function rebuild(d) {
    for (const v of [...bays.values(), ...pods.values()]) { station.remove(v.g); v.label.remove(); }
    bays.clear(); pods.clear(); pickables.length = 0;
    const bl = d.bays || [];
    bl.forEach((b, i) => bays.set(b.id, bayModule(b, i, bl.length)));
    (d.pods || []).forEach((p, i) => pods.set(p.id, podDrone(p, i)));
  }

  function update(d) {
    data = d;
    const key = JSON.stringify([(d.bays || []).map((b) => b.id), (d.pods || []).map((p) => p.id + p.color)]);
    if (key !== rosterKey) { rosterKey = key; rebuild(d); }
    const running = (d.tasks || []).filter((t) => t.status === 'running');
    activity = Math.min(1, running.length / 3 + (d.toolRate || 0) / 20);
    for (const b of d.bays || []) {
      const m = bays.get(b.id);
      if (!m) continue;
      m.state = !b.on ? 'dark' : b.working ? 'working' : b.ready ? 'ready' : 'key';
      m.label.innerHTML = `<b>${escapeHtml(b.name.toUpperCase())}</b><br><span style="opacity:.7">${m.state === 'working' ? 'WORKING' : m.state === 'ready' ? 'READY' : m.state === 'key' ? 'NEEDS KEY' : 'DARK'} · ${b.runs || 0} runs</span>`;
    }
    for (const p of d.pods || []) {
      const m = pods.get(p.id);
      if (!m) continue;
      const t = running.find((x) => x.pod === p.id || x.pod === p.name);
      m.busy = !!t;
      m.bay = t ? t.bay : null;
      m.label.innerHTML = `${escapeHtml(p.name.toUpperCase())}<br><span style="opacity:.7">ON TASK</span>`;
      m.label.dataset.hide = t ? '' : '1'; // idle pods sit in the hangar unlabeled so the core stays readable
      m.g.visible = p.on !== false;
    }
    // tool heat from the harness log (last 20 s)
    const now = Date.now();
    for (const r of d.log || []) {
      const at = typeof r.at === 'number' ? r.at : Date.parse(r.at);
      if (!(now - at < 20000)) continue;
      for (const [k, names] of Object.entries(TOOL_GROUPS)) if (names.some((n) => String(r.msg || '').includes(n))) tools[k].heat = 1;
    }
    // data packets flow from working bays to the core
    for (const m of bays.values()) if (m.state === 'working' && packets.length < 60) {
      for (let i = 0; i < 2; i++) {
        const s = new THREE.Mesh(new THREE.SphereGeometry(0.28, 8, 6), glow(pal.cyan));
        station.add(s);
        packets.push({ s, from: m.g.position.clone(), t: -Math.random() * 0.6 });
      }
    }
  }

  // ---- camera control: drag to orbit, wheel to zoom, slow auto-orbit
  let yaw = 0.6, pitch = 0.68, dist = 72, dragging = false, lx = 0, ly = 0, idleAt = 0;
  const el = renderer.domElement;
  const onDown = (e) => { dragging = true; lx = e.clientX; ly = e.clientY; el.style.cursor = 'grabbing'; el.setPointerCapture?.(e.pointerId); };
  const onMove = (e) => {
    if (!dragging) return;
    yaw -= (e.clientX - lx) * 0.006; pitch = Math.max(-1.2, Math.min(1.2, pitch + (e.clientY - ly) * 0.005));
    lx = e.clientX; ly = e.clientY; idleAt = performance.now();
  };
  const onUp = () => { dragging = false; el.style.cursor = 'grab'; };
  const onWheel = (e) => { e.preventDefault(); dist = Math.max(30, Math.min(160, dist * (1 + Math.sign(e.deltaY) * 0.08))); };
  const ray = new THREE.Raycaster();
  const onClick = (e) => {
    const r = el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const hit = ray.intersectObjects(pickables, false)[0];
    if (!hit) return;
    const u = hit.object.userData;
    if (u.kind === 'bay') onBay?.(u.id);
    if (u.kind === 'pod') onPod?.(u.id);
  };
  el.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('click', onClick);

  function resize() {
    const w = host.clientWidth || 800, h = host.clientHeight || 420;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  const v = new THREE.Vector3();
  function place(label, obj, dy = 3.5) {
    obj.getWorldPosition(v);
    v.y += dy;
    v.project(camera);
    const w = host.clientWidth, h = host.clientHeight;
    const vis = !label.dataset.hide && v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1;
    label.style.cssText = `position:absolute;left:${((v.x + 1) / 2) * w}px;top:${((1 - v.y) / 2) * h}px;transform:translate(-50%,-100%);text-align:center;color:#e8ecff;text-shadow:0 0 6px #000,0 0 2px #000;white-space:nowrap;display:${vis ? 'block' : 'none'}`;
  }

  let raf = 0, last = performance.now();
  function frame(now) {
    raf = nextFrame(frame);
    if (!frameOk()) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const t = now / 1000;
    if (motion && !dragging && now - idleAt > 4000) yaw += dt * 0.05;
    camera.position.set(Math.cos(yaw) * Math.cos(pitch) * dist, Math.sin(pitch) * dist, Math.sin(yaw) * Math.cos(pitch) * dist);
    camera.lookAt(0, 0, 0);

    ring.rotation.y += dt * (motion ? 0.08 + activity * 0.9 : 0);
    const pulse = 0.5 + 0.5 * Math.sin(t * (2 + activity * 6));
    reactor.scale.setScalar(1 + activity * 0.15 * pulse);
    reactorHalo.material.opacity = 0.22 + activity * 0.35 * pulse;
    collar.material.opacity = 0.6 + 0.3 * pulse;
    ringLights.material.color.copy(activity > 0.05 ? pal.cyan : pal.violet);

    for (const m of bays.values()) {
      const c = m.state === 'working' ? pal.cyan : m.state === 'ready' ? pal.green : m.state === 'key' ? pal.yellow : new THREE.Color(0x3a3f5a);
      m.lamp.material.color.copy(c);
      m.lamp.scale.setScalar(m.state === 'working' ? 1 + 0.5 * pulse : 1);
      m.beam.material.opacity = m.state === 'working' ? 0.35 + 0.5 * pulse : 0;
      place(m.label, m.g, 5);
    }
    let hangar = 0;
    for (const m of pods.values()) {
      if (m.busy && bays.get(m.bay)) {
        const b = bays.get(m.bay).g.position;
        const a = t * 1.4 + m.phase;
        m.target.set(b.x + Math.cos(a) * 5, b.y + 3 + Math.sin(a * 2) * 1.2, b.z + Math.sin(a) * 5);
      } else {
        const a = t * 0.35 + (hangar++ / Math.max(1, pods.size)) * Math.PI * 2;
        m.target.set(Math.cos(a) * 7, -6 + Math.sin(t + m.phase) * 0.6, Math.sin(a) * 7);
      }
      m.pos.lerp(m.target, Math.min(1, dt * 2.2));
      m.g.position.copy(m.pos);
      m.g.lookAt(m.target.x * 2 - m.pos.x, m.pos.y, m.target.z * 2 - m.pos.z);
      m.body.rotation.y += dt * 2;
      place(m.label, m.g, 2.4);
    }
    for (const k of Object.keys(tools)) {
      const tm = tools[k];
      tm.heat = Math.max(0, tm.heat - dt * 0.08);
      tm.lamp.material.color.copy(tm.heat > 0.02 ? tm.color : new THREE.Color(0x2a2f48));
      tm.lamp.scale.setScalar(1 + tm.heat * pulse);
      if (k === 'comm') tm.g.rotation.y += dt * (0.2 + tm.heat * 2);
    }
    for (let i = packets.length - 1; i >= 0; i--) {
      const p = packets[i];
      p.t += dt * 0.6;
      if (p.t >= 1) { station.remove(p.s); p.s.geometry.dispose(); packets.splice(i, 1); continue; }
      p.s.visible = p.t > 0;
      p.s.position.copy(p.from).multiplyScalar(1 - Math.max(0, p.t));
    }
    renderer.render(scene, camera);
  }
  raf = nextFrame(frame);

  function dispose() {
    cancelFrame(raf);
    ro.disconnect();
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    scene.traverse((o) => { o.geometry?.dispose?.(); const m = o.material; if (m) (Array.isArray(m) ? m : [m]).forEach((x) => x.dispose()); });
    renderer.dispose();
    host.innerHTML = '';
  }
  return { update, dispose };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
