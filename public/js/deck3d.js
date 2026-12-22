/* Deck 3D: the whole UI sits inside a live 3D space. Loads the owner's Spline export
   (/deck/duet-3d-deck.glb) as the cockpit; without it, the live station (station3d.js) is the backdrop.
   Named Spline parts are driven by live data; baked sample text is hidden (the real UI is the HTML). */
import * as THREE from '/vendor/three/three.module.js';
import { GLTFLoader } from '/vendor/three/GLTFLoader.js';
import { mountStation3D } from './station3d.js';
import { frameOk , nextFrame, cancelFrame } from './lib.js';

// The real UI floats over this, so hide every baked screen, label and console: keep only the environment (suns, reactor, prism, beams, power cells).
const HIDE = /^(Lane [AB]|Verdict|Reactor (Value|Unit)|Comm |Transmit|Nav |Power Label|Systems Tower)/;

export async function mountDeck3D(api) {
  const host = document.createElement('div');
  host.id = 'deck3d';
  host.style.cssText = 'position:fixed;inset:0;z-index:0;pointer-events:none';
  document.body.prepend(host);
  const motion = () => !document.documentElement.classList.contains('no-motion');

  let glb = null;
  try {
    const r = await fetch('/deck/duet-3d-deck.glb', { method: 'HEAD' });
    if (r.ok) glb = await new GLTFLoader().loadAsync('/deck/duet-3d-deck.glb');
  } catch { glb = null; }

  let feed = null;
  const poll = async () => {
    try { feed = await api.get('/api/station'); if (fallback) fallback.update(feed); } catch { /* server busy */ }
  };
  let fallback = null;
  if (!glb) {
    fallback = mountStation3D(host, {});
    host.querySelector('canvas').style.opacity = '0.55';
    await poll();
    const t = setInterval(poll, 4000);
    return { dispose() { clearInterval(t); fallback.dispose(); host.remove(); } };
  }

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
  renderer.setClearColor(0x000000, 0);
  host.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xb8c8ff, 0x10081e, 1.4));
  const key = new THREE.DirectionalLight(0xffffff, 1.2);
  key.position.set(300, 800, 900);
  scene.add(key);
  const root = glb.scene;
  scene.add(root);
  host.style.filter = 'saturate(1.1) brightness(.8)';
  host.style.opacity = '0.6';
  const parts = {};
  root.traverse((o) => { if (o.name) parts[o.name.replace(/_/g, ' ')] = o; if (HIDE.test((o.name || '').replace(/_/g, ' '))) o.visible = false; });
  const box = new THREE.Box3().setFromObject(root);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const camera = new THREE.PerspectiveCamera(40, 1, 1, 20000);
  const baseDist = Math.max(size.x, size.y) * 1.15;
  let mx = 0, my = 0;
  window.addEventListener('pointermove', (e) => { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; });
  const resize = () => { renderer.setSize(innerWidth, innerHeight, false); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); };
  addEventListener('resize', resize);
  resize();

  await poll();
  const timer = setInterval(poll, 3000);
  const charge = (name, frac) => { const o = parts['Power Charge ' + name]; if (o) { o.scale.y = Math.max(0.05, frac / (o.userData.base || (o.userData.base = 1))); } };
  let raf = 0, last = 0, hidden = false;
  document.addEventListener('visibilitychange', () => { hidden = document.hidden; });
  const frame = (now) => {
    raf = nextFrame(frame);
    if (hidden || now - last < 33 || !frameOk()) return;  // ~30 fps, paused when hidden: leaves the GPU to the model
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const t = now / 1000;
    const running = (feed?.tasks || []).filter((x) => x.status === 'running').length;
    const act = Math.min(1, running / 3 + (feed?.toolRate || 0) / 20);
    const m = motion();
    camera.position.set(center.x + (m ? mx * 160 : 0), center.y + 60 + (m ? -my * 90 : 0), center.z + baseDist);
    camera.lookAt(center.x, center.y, center.z);
    if (parts['Reactor Ring'] && m) parts['Reactor Ring'].rotateZ(dt * (0.3 + act * 3));
    if (parts['Judge Prism'] && m) parts['Judge Prism'].rotation.y += dt * (0.2 + act);
    for (const b of ['Beam Lane A', 'Beam Lane B', 'Beam Verdict']) {
      const o = parts[b];
      if (o?.material) { o.material.transparent = true; o.material.opacity = act > 0 ? 0.55 + 0.45 * Math.sin(t * 6) : 0.35; }
    }
    const view = String(window.__duetView || 'chat').toUpperCase();
    for (const [n, o] of Object.entries(parts)) if (n.startsWith('Nav Node ') && o.material) o.material.emissiveIntensity = n.endsWith(view) ? 2 : 0.4;
    renderer.render(scene, camera);
  };
  raf = nextFrame(frame);
  return {
    setUsage({ vram, ram, ssd } = {}) { if (vram != null) charge('VRAM', vram); if (ram != null) charge('RAM', ram); if (ssd != null) charge('SSD', ssd); },
    dispose() { cancelFrame(raf); clearInterval(timer); renderer.dispose(); host.remove(); },
  };
}
