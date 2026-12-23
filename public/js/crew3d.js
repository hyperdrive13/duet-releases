/* The live crew scene: SERAVEX in the middle, every crew member around it, the tools on the outer ring.
   What moves with meaning is real: act()/worker() are called for events of the running server (GET /api/crew/live).
   Idle agents only float. Cost rules: one renderer, shared geometries, one instanced mesh for all sparks, one Points
   object for the shell, no post-processing; 60 frames a second while the crew works or you touch it, 30 idle, 24 while a
   model writes (the card belongs to the model), none when the window is hidden. */
import * as THREE from '/vendor/three/three.module.js';

export const TOOL_HUBS = {
  web: { name: 'WEB', color: '--cyan', tools: ['web_search', 'fetch_url', 'research', 'send_message'] },
  files: { name: 'FILES', color: '--violet', tools: ['read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'artifact', 'project_map', 'undo_files'] },
  code: { name: 'COMMANDS', color: '--yellow', tools: ['run_command', 'run_program', 'finish_check', 'run_admin'] },
  mind: { name: 'MEMORY', color: '--magenta', tools: ['search_memory', 'save_memory', 'library_search', 'library_read', 'load_skill', 'search_skills', 'propose_belief', 'plan'] },
  out: { name: 'OTHER MODELS', color: '--green', tools: ['ask_premium', 'ask_partner'] },
  sys: { name: 'SYSTEM', color: '--red', tools: [] }
};
export const hubOf = (tool) => Object.keys(TOOL_HUBS).find((k) => TOOL_HUBS[k].tools.includes(tool)) || 'sys';

const css = (name, fb) => { const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim(); try { return new THREE.Color(v || fb); } catch { return new THREE.Color(fb); } };
const podColor = (p) => css(String(p.color || '').replace(/^var\((.*)\)$/, '$1') || '--violet', /^#/.test(p.color || '') ? p.color : '#9aa8ff');

export function mountCrew3D(host, { onPick } = {}) {
  const still = document.documentElement.classList.contains('no-motion');
  const C = { cyan: css('--cyan', '#3df2ff'), magenta: css('--magenta', '#ff3b6b'), violet: css('--violet', '#8b6cff'), green: css('--green', '#5cf2a6'), red: css('--red', '#ff4d5e') };
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(1.25, devicePixelRatio || 1));
  renderer.setClearColor(0, 0);
  const el = renderer.domElement;
  el.className = 'crew-canvas';
  const labels = document.createElement('div'); labels.className = 'crew-labels';
  host.replaceChildren(el, labels);

  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 1, 0.1, 600);
  scene.fog = new THREE.FogExp2(0x05070f, 0.011);
  scene.add(new THREE.HemisphereLight(0xa9c4ff, 0x1a0d2e, 1.1));
  const key = new THREE.DirectionalLight(0xffffff, 1.7); key.position.set(12, 30, 18); scene.add(key);
  const uni = { t: { value: 0 }, on: { value: 0 } };
  const add = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending };

  // soft light, drawn once and shared by every glow
  const spot = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'), r = g.createRadialGradient(32, 32, 0, 32, 32, 32); r.addColorStop(0, '#fff'); r.addColorStop(.25, 'rgba(255,255,255,.45)'); r.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = r; g.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c); })();
  const glow = (color, size, o = .6) => { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: spot, color, opacity: o, ...add })); s.scale.setScalar(size); return s; };

  /* ---- the grid: one plane, drawn in its shader; waves run outwards when the crew works */
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(260, 260), new THREE.ShaderMaterial({
    ...add, side: THREE.DoubleSide, uniforms: { ...uni, a: { value: C.cyan }, b: { value: C.magenta } },
    vertexShader: 'varying vec2 p; void main(){ p = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: `varying vec2 p; uniform float t, on; uniform vec3 a, b;
      float line(vec2 q, float w){ vec2 g = abs(fract(q - .5) - .5) / fwidth(q); return 1. - min(min(g.x, g.y) / w, 1.); }
      void main(){ float d = length(p), fade = smoothstep(105., 8., d);
        float wave = pow(max(0., sin(d * .22 - t * 2.2)), 14.) * (.12 + on);
        float g = line(p / 4., 1.1) * (.16 + wave * .9) + line(p / 20., 1.4) * .22;
        gl_FragColor = vec4(mix(a, b, smoothstep(10., 60., d)), 1.) * g * fade; }`
  }));
  floor.rotation.x = -Math.PI / 2; floor.position.y = -7; scene.add(floor);

  // stars
  { const n = 900, a = new Float32Array(n * 3); for (let i = 0; i < n; i++) { const r = 130 + Math.random() * 160, th = Math.random() * 6.283, y = Math.random() * 1.1 - .12; a.set([r * Math.cos(th), r * y * .7, r * Math.sin(th)], i * 3); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(a, 3));
    scene.add(new THREE.Points(g, new THREE.PointsMaterial({ color: 0xbfd2ff, size: 1.4, sizeAttenuation: false, fog: false, transparent: true, opacity: .7 }))); }

  /* ---- the head agent: a living core (shell of points moved in the shader, crystal, rings) */
  const core = new THREE.Group(); scene.add(core);
  const N = 2600, seed = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) { const y = 1 - 2 * (i + .5) / N, r = Math.sqrt(1 - y * y), th = i * 2.39996; seed.set([r * Math.cos(th), y, r * Math.sin(th)], i * 3); }
  const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.BufferAttribute(seed, 3));
  const shell = new THREE.Points(sg, new THREE.ShaderMaterial({
    ...add, uniforms: { ...uni, a: { value: C.cyan }, b: { value: C.magenta }, px: { value: renderer.getPixelRatio() } },
    vertexShader: `uniform float t, on, px; varying float h;
      void main(){ vec3 n = position; h = sin(n.x * 4. + t * 1.3) * sin(n.y * 5. - t) * sin(n.z * 4. + t * .7);
        vec4 v = modelViewMatrix * vec4(n * (4.4 + h * (.45 + on * 1.3)), 1.); gl_Position = projectionMatrix * v; gl_PointSize = px * (1.5 + h * 1.2 + on) * 55. / -v.z; }`,
    fragmentShader: 'uniform vec3 a, b; varying float h; void main(){ float d = length(gl_PointCoord - .5); if (d > .5) discard; gl_FragColor = vec4(mix(a, b, h * .9 + .35), (1. - d * 2.) * .85); }'
  }));
  shell.frustumCulled = false; core.add(shell);
  const heart = new THREE.Mesh(new THREE.IcosahedronGeometry(2.1, 0), new THREE.MeshStandardMaterial({ color: 0x0d1830, emissive: C.cyan, emissiveIntensity: .55, metalness: .6, roughness: .25, flatShading: true }));
  heart.userData.pick = 'seravex'; core.add(heart);
  const coreGlow = glow(C.cyan, 17, .38); core.add(coreGlow);
  const rings = [[6.6, C.cyan, 1.2, .25], [7.6, C.magenta, -.8, -.5], [8.5, C.violet, .5, 1.0]].map(([r, c, sp, tilt]) => {
    const m = new THREE.Mesh(new THREE.TorusGeometry(r, .045, 6, 120, Math.PI * 1.55), new THREE.MeshBasicMaterial({ color: c, opacity: .8, ...add })); m.rotation.x = Math.PI / 2 + tilt; m.userData.sp = sp; core.add(m); return m; });

  /* ---- shared shapes: each class of agent has its own body */
  const G = {
    commander: new THREE.IcosahedronGeometry(1.15, 0), engineer: new THREE.BoxGeometry(1.45, 1.45, 1.45), researcher: new THREE.OctahedronGeometry(1.25), analyst: new THREE.TetrahedronGeometry(1.45),
    surgeon: new THREE.DodecahedronGeometry(1.1, 0), writer: new THREE.CylinderGeometry(.75, 1.15, 1.6, 6), other: new THREE.IcosahedronGeometry(1.1, 1),
    halo: new THREE.TorusGeometry(1.95, .05, 6, 56), pad: new THREE.CylinderGeometry(2, 2.3, .25, 6), pillar: new THREE.CylinderGeometry(.03, .03, 1, 4), hub: new THREE.TorusKnotGeometry(.75, .2, 48, 8)
  };
  const padMat = new THREE.MeshStandardMaterial({ color: 0x101a33, metalness: .8, roughness: .35 });
  const pods = new Map(), hubs = new Map(), picks = [heart];
  const label = (cls) => { const d = document.createElement('div'); d.className = 'live-tag ' + cls; labels.append(d); return d; };
  const coreTag = label('lt-head');

  Object.entries(TOOL_HUBS).forEach(([id, h], i, all) => {
    const a = (i + .5) / all.length * Math.PI * 2, c = css(h.color, '#46e8ff'), g = new THREE.Group();
    g.position.set(Math.cos(a) * 27, 5.5, Math.sin(a) * 27);
    const knot = new THREE.Mesh(G.hub, new THREE.MeshStandardMaterial({ color: 0x0c1428, emissive: c, emissiveIntensity: .35, metalness: .5, roughness: .3 })), gl = glow(c, 5, .25);
    g.add(knot, gl); scene.add(g); const tag = label('lt-hub'); tag.textContent = h.name; tag.style.setProperty('--tc', `#${c.getHexString()}`);
    hubs.set(id, { g, knot, gl, tag, c, heat: 0 });
  });

  /* ---- sparks: every moving signal is one instance of one mesh, flying a curve */
  const MAX = 160, sparks = new THREE.InstancedMesh(new THREE.SphereGeometry(.2, 8, 6), new THREE.MeshBasicMaterial({ ...add }), MAX);
  sparks.frustumCulled = false; sparks.count = MAX; scene.add(sparks);
  const fly = Array.from({ length: MAX }, () => null), M = new THREE.Matrix4(), ZERO = new THREE.Matrix4().makeScale(0, 0, 0), v = new THREE.Vector3(), white = new THREE.Color('#fff');
  for (let i = 0; i < MAX; i++) { sparks.setMatrixAt(i, ZERO); sparks.setColorAt(i, white); }
  let nextSpark = 0;
  /* a stream of sparks from one moving thing to another */
  function stream(from, to, color, n = 9, speed = .95) {
    for (let k = 0; k < n; k++) { const i = nextSpark++ % MAX; fly[i] = { from, to, t: -k * .055, speed, lift: 3 + Math.random() * 2.5, side: (Math.random() - .5) * 1.6 }; sparks.setColorAt(i, color); }
    sparks.instanceColor.needsUpdate = true; wake(2500);
  }

  /* ---- beams: a curve that stays while two agents work together */
  const beams = new Map();
  const beamMat = (c) => new THREE.ShaderMaterial({ ...add, uniforms: { ...uni, c: { value: c }, k: { value: 0 } }, vertexShader: 'varying vec2 q; void main(){ q = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
    fragmentShader: 'varying vec2 q; uniform float t, k; uniform vec3 c; void main(){ float f = pow(fract(q.x * 3. - t * 1.1), 5.); gl_FragColor = vec4(c, (.16 + f * .9) * k); }' });
  function beam(id, on) {
    const p = pods.get(id); if (!p) return;
    let b = beams.get(id);
    if (on && !b) {
      const a = p.home.clone().multiplyScalar(.28).setY(1), m = p.home.clone().multiplyScalar(.62).setY(7), e = p.home.clone().setY(p.home.y + .2);
      b = { m: new THREE.Mesh(new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(a, m, e), 28, .09, 5), beamMat(p.c)), want: 1 }; scene.add(b.m); beams.set(id, b);
    }
    if (b) b.want = on ? 1 : 0;
  }

  let roster = '', data = { pods: [], tasks: [] }, picked = null, working = 0, writing = false;
  function place(list) {
    for (const p of pods.values()) { scene.remove(p.g); p.tag.remove(); p.mat.dispose(); p.halo.material.dispose(); }
    for (const b of beams.values()) { scene.remove(b.m); b.m.geometry.dispose(); b.m.material.dispose(); }
    pods.clear(); beams.clear(); picks.length = 1;
    const crew = list.filter((p) => p.id !== 'seravex'), inner = crew.length > 14 ? Math.ceil(crew.length / 2) : crew.length;
    crew.forEach((p, i) => {
      const far = i >= inner, n = far ? crew.length - inner : inner, a = ((far ? i - inner : i) / Math.max(1, n)) * Math.PI * 2 + (far ? .2 : 0) + Math.PI / 2, r = far ? 24 : 17;
      const g = new THREE.Group(), c = podColor(p), home = new THREE.Vector3(Math.cos(a) * r, far ? 2.6 : 0, Math.sin(a) * r);
      const mat = new THREE.MeshStandardMaterial({ color: c.clone().multiplyScalar(.35), emissive: c, emissiveIntensity: .35, metalness: .45, roughness: .3, flatShading: true });
      const body = new THREE.Mesh(G[p.class] || G.other, mat), halo = new THREE.Mesh(G.halo, new THREE.MeshBasicMaterial({ color: c, opacity: .5, ...add })), pad = new THREE.Mesh(G.pad, padMat), gl = glow(c, 5.4, .22);
      pad.position.y = -3.1; halo.rotation.x = Math.PI / 2; body.userData.pick = p.id; pad.userData.pick = p.id;
      g.add(body, halo, pad, gl); g.position.copy(home); scene.add(g); picks.push(body, pad);
      pods.set(p.id, { g, body, halo, gl, mat, c, home, tag: label('lt-pod'), ph: i * 1.7, heat: 0, busy: false, spin: 0, name: p.name });
    });
  }
  /* A name of the server's log or events -> the thing on the stage ('local' and the head agent are the core). */
  const node = (who) => { const w = String(who || '').toLowerCase().replace(/-clone.*$/, ''); return pods.get(w) || [...pods.values()].find((p) => p.name === w) || null; };
  const posOf = (who) => { const p = node(who); return p ? p.g.position : core.position; };

  function update(d) {
    data = d;
    const list = d.pods || [], k = list.map((p) => p.id + p.color + p.class).join();
    if (k !== roster) { roster = k; place(list); }
    const run = (d.tasks || []).filter((t) => t.status === 'running');
    const busy = new Set(run.flatMap((t) => [t.pod, ...(t.workers || []).filter((w) => w.status === 'running').map((w) => w.pod)]).filter(Boolean).map((n) => n.toLowerCase()));
    working = run.length;
    for (const [id, p] of pods) {
      const src = list.find((x) => x.id === id); p.busy = busy.has(p.name) || (src?.working || 0) > 0; p.off = src?.on === false; beam(id, p.busy);
      const s = `${p.busy ? 'busy' : ''} ${p.off ? 'off' : ''} ${picked === id ? 'sel' : ''}`; p.tag.className = `live-tag lt-pod ${s}`;
      const text = `${p.name}|${p.busy ? 'working' : ''}`; if (p.tag.dataset.k !== text) { p.tag.dataset.k = text; p.tag.style.setProperty('--tc', `#${p.c.getHexString()}`); p.tag.replaceChildren(Object.assign(document.createElement('b'), { textContent: p.name }), ...(p.busy ? [Object.assign(document.createElement('i'), { textContent: 'working' })] : [])); }
    }
    coreTag.className = `live-tag lt-head ${working ? 'busy' : ''}`; coreTag.textContent = d.headName || 'SERAVEX';
    wake(400);
  }
  /* events */
  function act({ who, tool, on, ok }) {
    const h = hubs.get(hubOf(tool)), p = node(who), from = posOf(who), c = p ? p.c : C.cyan;
    if (/spawn|summon|crew_run/.test(tool)) { if (p) p.heat = 1; return; }                    // the workers it starts show themselves
    if (on) { h.heat = 1; if (p) p.heat = 1; stream(from, h.g.position, c, 10); } else { stream(h.g.position, from, ok === false ? C.red : h.c, 7); }
  }
  function worker({ who, on, status }) { const p = node(who); if (!p) return; p.heat = 1; if (on) stream(core.position, p.g.position, C.cyan, 14, .8); else { stream(p.g.position, core.position, status === 'done' ? C.green : C.red, 14, .8); } }

  /* ---- camera: drag, wheel, a click flies to an agent */
  let yaw = .9, pitch = .36, dist = 54, wy = yaw, wp = pitch, wd = dist, drag = null, moved = 0, touched = 0;
  const look = new THREE.Vector3(), wl = new THREE.Vector3(), ray = new THREE.Raycaster(), m2 = new THREE.Vector2();
  const down = (e) => { drag = [e.clientX, e.clientY]; moved = 0; el.setPointerCapture?.(e.pointerId); };
  const move = (e) => { if (!drag) return; const dx = e.clientX - drag[0], dy = e.clientY - drag[1]; moved += Math.abs(dx) + Math.abs(dy); wy += dx * .006; wp = Math.max(.06, Math.min(1.35, wp + dy * .005)); drag = [e.clientX, e.clientY]; touched = performance.now(); wake(1500); };
  const up = (e) => { if (!drag) return; drag = null; if (moved > 6 || e.type === 'pointercancel') return; const r = el.getBoundingClientRect(); m2.set((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2); ray.setFromCamera(m2, camera); const hit = ray.intersectObjects(picks, false)[0]; onPick?.(hit ? hit.object.userData.pick : null); };
  const wheel = (e) => { e.preventDefault(); wd = Math.max(18, Math.min(95, wd * (1 + Math.sign(e.deltaY) * .09))); touched = performance.now(); wake(1500); };
  el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('wheel', wheel, { passive: false });
  function focus(id) {
    picked = id; const p = pods.get(id);
    if (p) { wl.copy(p.home).multiplyScalar(.8); const a = Math.atan2(p.home.z, p.home.x); wy += Math.atan2(Math.sin(a + .45 - wy), Math.cos(a + .45 - wy)); wd = 33; wp = .3; } else if (id === 'seravex') { wl.set(0, 0, 0); wd = 40; } else { wl.set(0, 0, 0); wd = 54; wp = .36; }
    touched = performance.now(); update(data); wake(2500);
  }

  let W = 1, H = 1;
  /* The middle of the free part of the stage is the middle of the scene: the list covers the left, the agent panel the right. */
  let shift = 0;
  const aim = () => { const wide = W > 700, want = wide ? ((picked ? 374 : 0) - 200) / 2 : 0; shift += (want - shift) * .12; if (Math.abs(want - shift) < .5) shift = want; camera.setViewOffset(W, H, shift, 14, W, H); };
  const size = () => { W = host.clientWidth || 800; H = host.clientHeight || 500; renderer.setSize(W, H, false); camera.aspect = W / H; camera.updateProjectionMatrix(); wake(300); };
  const ro = new ResizeObserver(size); ro.observe(host); 

  const seen = (tag, pos, dy) => { v.copy(pos); v.y += dy; v.project(camera); const ok = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05; if (tag._on !== ok) { tag._on = ok; tag.style.opacity = ok ? '' : '0'; } if (ok) tag.style.transform = `translate(${((v.x + 1) / 2 * W).toFixed(1)}px,${((1 - v.y) / 2 * H).toFixed(1)}px) translate(-50%,-100%)`; };

  /* ---- the loop */
  let moving = performance.now();                                    // two minutes without the mouse: 12 frames a second are enough
  const alive = () => { moving = performance.now(); }; window.addEventListener('pointermove', alive, { passive: true });
  let raf = 0, last = 0, acc = 0, until = 0, on = 0, frames = 0;
  function wake(ms) { until = Math.max(until, performance.now() + ms); }
  const gap = (now) => { const fx = document.documentElement.dataset.fx || 'balanced'; if (fx === 'minimal') return 250; if (writing && fx !== 'full') return 41; return now < until || working ? 0 : now - moving < 120_000 ? 32 : 80; };
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (now - acc < gap(now)) return;
    acc = now; frames++;
    const dt = Math.min(.05, (now - last) / 1000 || 0); last = now;
    const s = still ? 0 : dt, busy = Math.min(1, working / 2 + (writing ? .25 : 0)), ez = 1 - Math.exp(-dt * 4);
    on += (busy - on) * ez; uni.t.value += s * (1 + on * .8); uni.on.value = on; const t = uni.t.value;
    if (!still && !drag && !picked && now - touched > 4000) wy += dt * (.045 + on * .05);
    yaw += (wy - yaw) * ez; pitch += (wp - pitch) * ez; dist += (wd - dist) * ez; look.lerp(wl, ez);
    camera.position.set(look.x + Math.cos(yaw) * Math.cos(pitch) * dist, look.y + Math.sin(pitch) * dist, look.z + Math.sin(yaw) * Math.cos(pitch) * dist); camera.lookAt(look); aim();
    heart.rotation.y += s * (.35 + on * 1.6); heart.rotation.x += s * .2; heart.scale.setScalar(1 + Math.sin(t * 2.4) * (.03 + on * .07)); shell.rotation.y -= s * .12; coreGlow.material.opacity = .3 + on * .35;
    for (const r of rings) r.rotation.z += s * r.userData.sp * (.35 + on * 1.7);
    for (const p of pods.values()) {
      p.heat = Math.max(0, p.heat - dt * .7); const live = p.busy ? 1 : p.heat;
      p.g.position.y = p.home.y + Math.sin(t * .9 + p.ph) * .35 + live * 1.2 * (.6 + .4 * Math.sin(t * 2 + p.ph));
      p.body.rotation.y += s * (.35 + live * 3); p.body.rotation.x += s * live * 1.4; p.halo.rotation.z += s; p.halo.rotation.x = Math.PI / 2 + Math.sin(t * 1.1 + p.ph) * (.12 + live * .5);
      p.mat.emissiveIntensity = p.off ? .04 : .35 + live * .9; p.gl.material.opacity = p.off ? .03 : .2 + live * .4; p.halo.scale.setScalar(1 + live * .16 * Math.sin(t * 5)); seen(p.tag, p.g.position, 2.6);
    }
    for (const h of hubs.values()) { h.heat = Math.max(0, h.heat - dt * .45); h.knot.rotation.y += s * (.3 + h.heat * 5); h.knot.rotation.x += s * .2; h.knot.material.emissiveIntensity = .3 + h.heat * 1.3; h.gl.material.opacity = .18 + h.heat * .5; h.g.position.y = 5.5 + Math.sin(t * .6 + h.g.position.x) * .4; seen(h.tag, h.g.position, 1.9); }
    seen(coreTag, core.position, 8.2);
    for (const [id, b] of beams) { const k = b.m.material.uniforms.k; k.value += (b.want - k.value) * ez; if (!b.want && k.value < .02) { scene.remove(b.m); b.m.geometry.dispose(); b.m.material.dispose(); beams.delete(id); } }
    let dirty = false;
    for (let i = 0; i < MAX; i++) {
      const f = fly[i]; if (!f) continue; dirty = true; f.t += dt * f.speed;
      if (f.t >= 1) { fly[i] = null; sparks.setMatrixAt(i, ZERO); continue; }
      if (f.t <= 0) { sparks.setMatrixAt(i, ZERO); continue; }
      const u = f.t * f.t * (3 - 2 * f.t), hump = Math.sin(u * Math.PI); v.lerpVectors(f.from, f.to, u); v.y += hump * f.lift; v.x += hump * f.side; v.z += hump * f.side;
      M.makeScale(1 + hump * .7, 1 + hump * .7, 1 + hump * .7).setPosition(v); sparks.setMatrixAt(i, M);
    }
    if (dirty) sparks.instanceMatrix.needsUpdate = true;
    renderer.render(scene, camera);
  }
  const vis = () => { cancelAnimationFrame(raf); raf = 0; if (!document.hidden) { last = performance.now(); raf = requestAnimationFrame(frame); } };
  document.addEventListener('visibilitychange', vis);
  size(); vis();

  return {
    update, act, worker, focus,
    writing: (b) => { writing = b; },
    stats: () => ({ frames, calls: renderer.info.render.calls, triangles: renderer.info.render.triangles }),
    dispose() {
      cancelAnimationFrame(raf); ro.disconnect(); window.removeEventListener('pointermove', alive); document.removeEventListener('visibilitychange', vis);
      const gone = new Set(); scene.traverse((o) => { for (const x of [o.geometry, ...[o.material].flat()]) if (x && !gone.has(x)) { gone.add(x); x.dispose?.(); } });
      Object.values(G).forEach((g) => g.dispose()); spot.dispose(); renderer.dispose(); renderer.forceContextLoss?.(); host.replaceChildren();
    }
  };
}
