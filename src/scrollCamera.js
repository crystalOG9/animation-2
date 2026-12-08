import * as THREE from 'three';
import Lenis from 'lenis';
import { clamp01, smoothstep } from './utils.js';

const BLOCK_ORBIT_PLANES = [
  { dir: new THREE.Vector3(0.39, 0.185, 0.889), dist: 3, look: new THREE.Vector3(0, 0, 0) },
  { dir: new THREE.Vector3(0.62, -0.05, 0.78), dist: 2.05, look: new THREE.Vector3(0.12, 0, 0) },
  { dir: new THREE.Vector3(-0.75, 0.08, 0.66), dist: 2.3, look: new THREE.Vector3(-0.04, 0.03, 0) },
];

const SPANS = {
  plane: 0.5,
  crossBlock: 1.0,
  diveToSchool: 1.5,
  schoolSpan: 0.9,
  diveToFooter: 1.2,
};

const SCHOOL_CAM = new THREE.Vector3(0, -84, -88);
const SCHOOL_LOOK = new THREE.Vector3(0, -84, -128);
const FOOTER_CAM = new THREE.Vector3(0, -118, -104);
const FOOTER_LOOK = new THREE.Vector3(0, -122, -150);

const CHAPTER_COUNT = 4;
const LEG_WEIGHTS = { plane: 0.9, block: 1.2, toS: 1.1, chapter: 0.5, footer: 1.4 };
const BREATH_CFG = { k: 0.6, sigma: 0.13 };

const MAGNET_CFG = {
  idleWheel: 160,
  idleNative: 300,
  idleV: 0.35,
  look: 0.25,
  commit: 0.22,
  commitPx: 150,
  settleFull: 1.1,
  settleMin: 0.45,
  reducedGlide: 0.3,
  tapSlop: 10,
};

const FREE_CFG = {
  cap: 3.5,
  surfaceCap: 0.5,
  surfaceIn: 0.75,
  surfaceFull: 0.35,
  surfaceOut: 0.3,
  fishLead: 0.22,
  fishRange: 0.5,
  fishHoldMin: 0.05,
  fishHoldMax: 1.2,
  moveOn: 0.25,
  moveOff: 0.08,
  settleMs: 120,
};

const KEY_NAV = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End']);

function sampleLut(lut, t) {
  const x = clamp01(t) * (lut.length - 1);
  const i = Math.floor(x);
  return i >= lut.length - 1 ? lut[lut.length - 1] : lut[i] + (lut[i + 1] - lut[i]) * (x - i);
}

function invertLut(lut, y) {
  const n = lut.length - 1;
  if (y <= lut[0]) return 0;
  if (y >= lut[n]) return 1;
  let lo = 0;
  let hi = n;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (lut[mid] <= y) lo = mid;
    else hi = mid;
  }
  return (lo + (y - lut[lo]) / Math.max(1e-9, lut[hi] - lut[lo])) / n;
}

function buildBreathLut(cf, k, sigma) {
  const lut = new Float32Array(257);
  let a = cf;
  for (let iter = 0; iter < 12; iter++) {
    let acc = 0;
    lut[0] = 0;
    for (let i = 1; i <= 256; i++) {
      const u = (i - 0.5) / 256;
      const f = (u - a) / sigma;
      acc += Math.sin(Math.PI * u) * (1 - k * Math.exp(-f * f));
      lut[i] = acc;
    }
    for (let i = 1; i <= 256; i++) lut[i] /= acc;
    a += (cf - sampleLut(lut, a)) * 0.9;
  }
  return lut;
}

export function createCameraRig({ scene, canvas, sizes, caps }) {
  const camera = new THREE.PerspectiveCamera(35, sizes.width / Math.max(1, sizes.height), 0.1, 160);
  const upVec = new THREE.Vector3(0, 1, 0);

  const framePos = (out, center, size, spec) =>
    out.copy(spec.dir).normalize().multiplyScalar(spec.dist * size).add(center);
  const frameLook = (out, center, size, spec) =>
    out.copy(spec.look).multiplyScalar(size).add(center);

  const seedPos = framePos(new THREE.Vector3(), new THREE.Vector3(0, 0, 0), 3.6, BLOCK_ORBIT_PLANES[0]);
  const seedLook = new THREE.Vector3(0, 0, 0);
  camera.position.copy(seedPos);
  camera.lookAt(seedLook);
  scene.add(camera);

  let stopsBuilt = false;
  let camPts = [];
  let lookPts = [];
  let stopTimes = [];
  let blocksSpan = 0;
  let totalSpan = 0;
  let sFramedT = 1;
  let footerStartT = 1;
  let closingIndex = -1;
  let chapterTimes = null;

  const mobileLift = caps.isMobile ? 0.14 : 0;
  const introOffset = new THREE.Vector3();
  const pos = new THREE.Vector3();
  const look = new THREE.Vector3();
  const lookTarget = new THREE.Vector3().copy(seedLook);
  const gazeDir = new THREE.Vector3();
  const gazeRight = new THREE.Vector3();
  const gazeLook = new THREE.Vector3();

  const ptr = { x: 0, y: 0 };
  const parallax = new THREE.Vector2();
  const parallaxTarget = new THREE.Vector2();
  const parallaxLayers = { block: 0.3, bg: 0.12 };

  const dragCfg = { sens: 0.0035, friction: 0.985, releasePower: 1.2, axisThresh: 6 };
  const drag = { active: false, pointerId: null, lastX: 0, lastY: 0, startX: 0, startY: 0, axis: null, ice: null, began: false };
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  let vy = 0;
  let gaze = 0;
  let prevY = null;
  let introActive = false;
  let introLift = 0;
  let blocksRef = null;
  let progressRef = 0;

  function buildStops(showcase) {
    if (!showcase?.blocks?.length) return false;
    const sorted = showcase.blocks.slice().sort((a, b) => (a.config.t ?? 0) - (b.config.t ?? 0));
    blocksRef = sorted;

    camPts = [];
    lookPts = [];
    const rawT = [];
    let acc = 0;
    const planesPerBlock = BLOCK_ORBIT_PLANES.length;

    for (let g = 0; g < sorted.length; g++) {
      const center = sorted[g].config.position;
      const size = sorted[g].config.crystalSize ?? 3.6;
      for (let b = 0; b < planesPerBlock; b++) {
        const p = framePos(new THREE.Vector3(), center, size, BLOCK_ORBIT_PLANES[b]);
        if (caps.isMobile && camPts.length > 0) {
          p.sub(center).multiplyScalar(1.52).add(center);
        }
        camPts.push(p);
        lookPts.push(frameLook(new THREE.Vector3(), center, size, BLOCK_ORBIT_PLANES[b]));
        rawT.push(acc);
        if (b < planesPerBlock - 1) acc += SPANS.plane / Math.max(1, planesPerBlock - 1);
      }
      if (g < sorted.length - 1) acc += SPANS.crossBlock;
    }

    blocksSpan = acc;
    const sCam = SCHOOL_CAM.clone();
    const sLook = SCHOOL_LOOK.clone();
    if (caps.isMobile) sCam.sub(sLook).multiplyScalar(1.3).add(sLook);

    acc += SPANS.diveToSchool;
    camPts.push(sCam);
    lookPts.push(sLook);
    rawT.push(acc);
    closingIndex = camPts.length - 1;

    const cStart = acc;
    acc += SPANS.schoolSpan;
    camPts.push(sCam);
    lookPts.push(sLook);
    rawT.push(acc);

    const fStart = acc;
    acc += SPANS.diveToFooter;
    camPts.push(FOOTER_CAM.clone());
    lookPts.push(FOOTER_LOOK.clone());
    rawT.push(acc);

    totalSpan = acc || 1;
    sFramedT = cStart / totalSpan;
    footerStartT = fStart / totalSpan;
    stopTimes = rawT.map((v) => v / totalSpan);
    chapterTimes = Array.from({ length: CHAPTER_COUNT + 1 }, (_, i) => sFramedT + ((footerStartT - sFramedT) * i) / CHAPTER_COUNT);
    stopsBuilt = true;
    return true;
  }

  function sampleStops(t, outPos, outLook) {
    const n = stopTimes.length;
    if (t <= stopTimes[0]) {
      outPos.copy(camPts[0]);
      outLook.copy(lookPts[0]);
      return;
    }
    if (t >= stopTimes[n - 1]) {
      outPos.copy(camPts[n - 1]);
      outLook.copy(lookPts[n - 1]);
      return;
    }
    for (let i = 0; i < n - 1; i++) {
      if (t >= stopTimes[i] && t <= stopTimes[i + 1]) {
        const u = smoothstep((t - stopTimes[i]) / Math.max(1e-9, stopTimes[i + 1] - stopTimes[i]), 0, 1);
        outPos.copy(camPts[i]).lerp(camPts[i + 1], u);
        outLook.copy(lookPts[i]).lerp(lookPts[i + 1], u);
        return;
      }
    }
  }

  function chapterLean(t) {
    if (caps.reducedMotion || !stopsBuilt || t <= sFramedT || footerStartT <= sFramedT) return 0;
    const s = Math.min(1, (t - sFramedT) / (footerStartT - sFramedT)) * CHAPTER_COUNT;
    const tail = t > footerStartT ? 1 - smoothstep(t, footerStartT, footerStartT + (1 - footerStartT) * 0.5) : 1;
    return s * 0.025 * tail;
  }

  function samplePose(t, outPos, outLook) {
    if (!stopsBuilt) return false;
    const u = clamp01(t);
    sampleStops(u, outPos, outLook);
    const lean = chapterLean(u);
    if (lean > 0) outPos.lerp(outLook, lean);
    return true;
  }

  function iceUnderPointer(clientX, clientY) {
    if (!blocksRef?.length) return null;
    ndc.set((clientX / Math.max(1, sizes.width)) * 2 - 1, -(clientY / Math.max(1, sizes.height)) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const meshes = blocksRef.map((b) => b.iceMesh).filter(Boolean);
    const hits = raycaster.intersectObjects(meshes, false);
    if (!hits.length || hits[0].distance > 40) return null;
    return blocksRef.find((b) => b.iceMesh === hits[0].object) || null;
  }

  const onPointerMove = (e) => {
    ptr.x = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
    ptr.y = -(e.clientY / Math.max(1, window.innerHeight)) * 2 + 1;
    if (!caps.isMobile && !drag.active && canvas) {
      canvas.style.cursor = !introActive && iceUnderPointer(e.clientX, e.clientY) ? 'grab' : '';
    }
  };

  const onDragDown = (e) => {
    if (introActive) return;
    const ice = iceUnderPointer(e.clientX, e.clientY);
    if (!ice) return;
    drag.active = true;
    drag.ice = ice;
    drag.pointerId = e.pointerId;
    drag.lastX = drag.startX = e.clientX;
    drag.lastY = drag.startY = e.clientY;
    drag.axis = e.pointerType === 'touch' ? null : 'free';
    if (e.pointerType !== 'touch') {
      drag.began = true;
      ice.beginDrag();
      canvas.style.cursor = 'grabbing';
    } else {
      drag.began = false;
    }
  };

  const onDragMove = (e) => {
    if (!drag.active || e.pointerId !== drag.pointerId || !drag.ice) return;
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    if (e.pointerType === 'touch') {
      if (drag.axis === null) {
        const ax = e.clientX - drag.startX;
        const ay = e.clientY - drag.startY;
        if (Math.abs(ax) < dragCfg.axisThresh && Math.abs(ay) < dragCfg.axisThresh) return;
        drag.axis = Math.abs(ax) > Math.abs(ay) ? 'x' : 'scroll';
        if (drag.axis === 'x') {
          drag.began = true;
          drag.ice.beginDrag();
        }
      }
      if (drag.axis === 'scroll' || !drag.began) return;
      drag.ice.dragRotate(dx * dragCfg.sens, 0);
      return;
    }
    drag.ice.dragRotate(dx * dragCfg.sens, dy * dragCfg.sens);
  };

  const onDragUp = (e) => {
    if (!drag.active || (e.pointerId != null && e.pointerId !== drag.pointerId)) return;
    drag.active = false;
    drag.pointerId = null;
    drag.axis = null;
    if (drag.ice && drag.began) drag.ice.endDrag(dragCfg.releasePower);
    drag.ice = null;
    drag.began = false;
    if (!caps.isMobile && canvas) canvas.style.cursor = '';
  };

  window.addEventListener('pointermove', onPointerMove, { passive: true });
  canvas.addEventListener('pointerdown', onDragDown);
  window.addEventListener('pointermove', onDragMove, { passive: true });
  window.addEventListener('pointerup', onDragUp);
  window.addEventListener('pointercancel', onDragUp);

  return {
    instance: camera,
    planesPerBlock: BLOCK_ORBIT_PLANES.length,
    dragCfg,
    drag,
    parallaxLayers,
    introOffset,
    get introActive() {
      return introActive;
    },
    set introActive(v) {
      introActive = v;
    },
    get introLift() {
      return introLift;
    },
    set introLift(v) {
      introLift = v;
    },
    get vy() {
      return vy;
    },
    buildStops,
    samplePose,
    getStartPosition(out) {
      return out.copy(stopsBuilt ? camPts[0] : seedPos);
    },
    getStopTimes() {
      return stopsBuilt ? stopTimes : null;
    },
    getCalmScale() {
      return !stopsBuilt || !totalSpan ? 1 : blocksSpan / totalSpan;
    },
    getSFramedT() {
      return stopsBuilt ? sFramedT : 1;
    },
    getChapterTimes() {
      return stopsBuilt ? chapterTimes : null;
    },
    getFooterStartT() {
      return stopsBuilt ? footerStartT : 1;
    },
    getClosingPose(outPos, outLook) {
      if (!stopsBuilt || closingIndex < 0) return false;
      outPos.copy(camPts[closingIndex]);
      outLook.copy(lookPts[closingIndex]);
      if (mobileLift) outLook.y -= mobileLift * outPos.distanceTo(outLook);
      return true;
    },
    getDiveInfo(out = {}) {
      if (!stopsBuilt || closingIndex < 1) return null;
      out.t0 = stopTimes[closingIndex - 1];
      out.t1 = stopTimes[closingIndex];
      out.y0 = camPts[closingIndex - 1].y;
      out.y1 = camPts[closingIndex].y;
      out.b3First = stopTimes[Math.max(0, closingIndex - BLOCK_ORBIT_PLANES.length)];
      out.yF = camPts[camPts.length - 1].y;
      out.footCam = camPts[camPts.length - 1];
      return out;
    },
    getParallaxOffset(out, scale) {
      return out.set(-parallax.x * scale, -parallax.y * scale * 0.6, 0);
    },
    getProgress() {
      return progressRef;
    },
    resize() {
      camera.aspect = sizes.width / Math.max(1, sizes.height);
      camera.updateProjectionMatrix();
    },
    update({ delta, elapsed, progress }) {
      progressRef = clamp01(progress);
      if (stopsBuilt) {
        samplePose(progressRef, pos, look);
      } else {
        pos.copy(seedPos);
        look.copy(seedLook);
      }

      pos.add(introOffset);
      if (mobileLift && (!introActive || introLift > 0)) {
        const k = introActive ? introLift : 1;
        look.y -= k * mobileLift * pos.distanceTo(look);
      }

      if (introActive) {
        camera.position.copy(pos);
        lookTarget.copy(look);
      } else {
        camera.position.lerp(pos, 0.1);
        lookTarget.lerp(look, 0.1);
      }

      if (introActive || caps.reducedMotion) {
        parallaxTarget.set(0, 0);
      } else if (caps.isMobile) {
        const t = elapsed / 1000;
        parallaxTarget.set(Math.sin(t * 0.13) * 0.6, Math.cos(t * 0.11) * 0.45);
      } else {
        parallaxTarget.set(ptr.x, ptr.y);
      }
      parallax.lerp(parallaxTarget, 0.05);

      const dt = Math.min(delta, 100) / 1000;
      const curY = camera.position.y;
      if (prevY !== null && dt > 0) vy = (curY - prevY) / dt;
      prevY = curY;

      let targetGaze = 0;
      if (stopsBuilt && !introActive && closingIndex > 0 && !caps.reducedMotion) {
        const y0 = camPts[closingIndex - 1].y;
        const y1 = camPts[closingIndex].y;
        if (curY < Math.max(y0, y1) - 0.01 && curY > Math.min(y0, y1) + 0.01) {
          targetGaze = Math.max(-0.137, Math.min(0.137, vy * 0.002));
        }
      }
      gaze += (targetGaze - gaze) * Math.min(1, dt * 8);
      if (Math.abs(gaze) < 1e-5) gaze = 0;

      if (gaze !== 0) {
        gazeDir.copy(lookTarget).sub(camera.position);
        gazeRight.crossVectors(gazeDir, upVec).normalize();
        gazeDir.applyAxisAngle(gazeRight, gaze);
        gazeLook.copy(camera.position).add(gazeDir);
        camera.lookAt(gazeLook);
      } else {
        camera.lookAt(lookTarget);
      }
    },
    dispose() {
      window.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerdown', onDragDown);
      window.removeEventListener('pointermove', onDragMove);
      window.removeEventListener('pointerup', onDragUp);
      window.removeEventListener('pointercancel', onDragUp);
      scene.remove(camera);
    },
  };
}

export function createScrollEngine({ sizes, caps, cameraRig, showcase }) {
  const proxy = document.querySelector('.scroll-proxy');
  let stops = [];
  let kinds = [];
  let weights = [];
  let s0 = [];
  let totalWeight = 12.3;
  let mapReady = false;
  let limitPx = 1;
  let footerLut = null;

  let sigma = 0;
  let sigmaS = 0;
  let progress = 0;
  let target = 0;
  let speed = 0;
  let dir = 1;
  let moving = false;
  let settled = false;
  let settledIndex = -1;
  let settledSince = 0;
  let stillSince = 0;
  let locked = true;
  let fishHoldState = null;

  // Magnet glider state
  let magState = 'idle';
  let magIndex = 0;
  let magPrevY = 0;
  let magV = 0;
  let magSrc = null;
  let magLastDir = 1;
  let magLastMove = 0;
  let magLastWheel = -1e9;
  let magGlide = null;
  let magTouch = null;
  let magTouching = false;
  let needsMeasure = false;
  let resizeAt = 0;

  try {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  } catch {
    // Ignore
  }

  function measureLimit() {
    const h = proxy?.offsetHeight || 0;
    limitPx = Math.max(1, h - (sizes.height || window.innerHeight));
  }

  function setProxyHeight() {
    if (!proxy) return;
    const hasLvh = typeof CSS !== 'undefined' && CSS.supports?.('height', '1lvh');
    const vh = ((mapReady ? totalWeight : 12.3) + 1) * 100;
    proxy.style.height = `${vh.toFixed(2)}${hasLvh ? 'lvh' : 'vh'}`;
    measureLimit();
  }

  function buildStopList() {
    const times = cameraRig.getStopTimes();
    if (!times?.length || !showcase?.blocks?.length) return false;
    const planes = cameraRig.planesPerBlock || 3;
    const blockCount = Math.min(Math.floor(times.length / planes), showcase.blocks.length);
    const list = [];
    for (let b = 0; b < blockCount; b++) {
      for (let p = 0; p < planes; p++) {
        list.push({ t: times[b * planes + p], kind: 'block', block: b, plane: p });
      }
    }
    const sT = cameraRig.getSFramedT();
    if (sT < 1) {
      (cameraRig.getChapterTimes() || [sT]).forEach((t, idx) =>
        list.push({ t, kind: idx === 0 ? 's' : 'chapter', block: -1, plane: -1, chapter: idx })
      );
    }
    list.push({ t: 1, kind: 'footer', block: -1, plane: -1 });
    stops = list;
    kinds = [];
    for (let i = 0; i < stops.length - 1; i++) {
      const next = stops[i + 1];
      const cur = stops[i];
      kinds.push(
        next.kind === 'footer'
          ? 'footer'
          : next.kind === 'chapter'
            ? 'chapter'
            : next.kind === 's'
              ? 'toS'
              : cur.block !== next.block
                ? 'block'
                : 'plane'
      );
    }
    weights = kinds.map((k) => Math.max(0.05, LEG_WEIGHTS[k] ?? 1));
    totalWeight = 0;
    s0 = [0];
    for (const w of weights) s0.push((totalWeight += w));
    for (let i = 0; i < s0.length; i++) s0[i] /= totalWeight;
    mapReady = true;
    return true;
  }

  function getSurfaceLut(waterline) {
    if (!waterline) return null;
    const footStart = cameraRig.getFooterStartT();
    if (footStart >= 1) return null;
    const key = `${footStart}:${waterline.surfaceY}`;
    if (footerLut?.key === key) return footerLut;

    const p0 = new THREE.Vector3();
    const l0 = new THREE.Vector3();
    const ys = new Float32Array(257);
    let cross = -1;
    let prevDiff = 0;
    for (let i = 0; i <= 256; i++) {
      cameraRig.samplePose(footStart + (i / 256) * (1 - footStart), p0, l0);
      ys[i] = p0.y;
      const diff = p0.y - waterline.planeYAt(p0.z);
      if (i > 0 && cross < 0 && prevDiff > 0 && diff <= 0) {
        cross = (i - 1 + prevDiff / (prevDiff - diff)) / 256;
      }
      prevDiff = diff;
    }
    const yStart = ys[0];
    const yEnd = ys[256];
    if (cross < 0 || Math.abs(yEnd - yStart) < 0.001) {
      footerLut = { key, uc: null, qOfU: (m) => m, uOfQ: (m) => m };
      return footerLut;
    }
    const f = new Float32Array(257);
    for (let i = 0; i <= 256; i++) {
      f[i] = i === 0 ? 0 : Math.max(f[i - 1] + 1e-7, (yStart - ys[i]) / (yStart - yEnd));
    }
    for (let i = 0; i <= 256; i++) f[i] /= f[256];
    const normY = (y) => clamp01((yStart - y) / (yStart - yEnd));
    if (caps.reducedMotion) {
      footerLut = { key, cf: sampleLut(f, cross), uc: cross, qOfU: (m) => m, uOfQ: (m) => m, uOfY: (y) => invertLut(f, normY(y)) };
      return footerLut;
    }
    const cf = sampleLut(f, cross);
    const g = buildBreathLut(cf, BREATH_CFG.k, BREATH_CFG.sigma);
    footerLut = {
      key,
      cf,
      uc: invertLut(g, cf),
      qOfU: (m) => invertLut(f, sampleLut(g, m)),
      uOfQ: (m) => invertLut(g, sampleLut(f, m)),
      uOfY: (y) => invertLut(g, normY(y)),
    };
    return footerLut;
  }

  function sigmaOfS(s) {
    const n = s0.length - 1;
    if (s <= 0) return 0;
    if (s >= 1) return n;
    let lo = 0;
    let hi = n;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (s0[mid] <= s) lo = mid;
      else hi = mid;
    }
    return lo + (s - s0[lo]) / Math.max(1e-9, s0[lo + 1] - s0[lo]);
  }

  function sOfSigma(sig) {
    const n = s0.length - 1;
    if (sig <= 0) return 0;
    if (sig >= n) return 1;
    const i = Math.floor(sig);
    return s0[i] + (s0[i + 1] - s0[i]) * (sig - i);
  }

  function tOfSigma(sig, waterline) {
    const n = stops.length - 1;
    if (sig <= 0) return stops[0].t;
    if (sig >= n) return stops[n].t;
    const i = Math.floor(sig);
    let u = sig - i;
    if (i === n - 1 && !caps.reducedMotion) {
      const lut = getSurfaceLut(waterline);
      if (lut) u = lut.qOfU(u);
    }
    return stops[i].t + (stops[i + 1].t - stops[i].t) * u;
  }

  const lenis = new Lenis({
    lerp: 0.1,
    smoothWheel: !caps.reducedMotion,
    syncTouch: !caps.reducedMotion,
    syncTouchLerp: 0.07,
    touchInertiaExponent: 1.65,
    autoRaf: false,
    virtualScroll(data) {
      const ev = data.event;
      if (!ev) return true;
      if (ev.type === 'wheel') {
        if (ev.ctrlKey || Math.abs(data.deltaX) > Math.abs(data.deltaY)) return false;
        if (locked) {
          if (ev.cancelable) ev.preventDefault();
          return false;
        }
        magState = 'free';
        magGlide = null;
        magSrc = 'wheel';
        if (data.deltaY) magLastDir = Math.sign(data.deltaY);
        magLastWheel = performance.now();
        return true;
      }
      if (ev.type === 'touchstart') {
        if (ev.touches?.length > 1) {
          magTouch = null;
          magTouching = false;
          return false;
        }
        const t0 = ev.touches?.[0];
        if (!t0) return true;
        magTouch = { x0: t0.clientX, y0: t0.clientY, axis: null };
        if (locked) return false;
        magTouching = true;
        magState = 'free';
        magGlide = null;
        magSrc = 'touch';
        return true;
      }
      if (ev.type === 'touchmove') {
        if (!magTouch) return true;
        if (ev.touches?.length > 1) {
          magTouch = null;
          magTouching = false;
          return false;
        }
        if (ev.cancelable && !caps.reducedMotion) ev.preventDefault();
        const t0 = ev.touches?.[0];
        if (!t0 || locked) return false;
        const dx = t0.clientX - magTouch.x0;
        const dy = t0.clientY - magTouch.y0;
        if (magTouch.axis === null) {
          if (Math.abs(dx) < cameraRig.dragCfg.axisThresh && Math.abs(dy) < cameraRig.dragCfg.axisThresh) return false;
          magTouch.axis = cameraRig.drag.active && cameraRig.drag.axis ? (cameraRig.drag.axis === 'x' ? 'x' : 'y') : Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        }
        if (magTouch.axis !== 'y') return false;
        magTouching = true;
        magState = 'free';
        magGlide = null;
        magSrc = 'touch';
        if (dy) magLastDir = -Math.sign(dy) || magLastDir;
        return true;
      }
      if (ev.type === 'touchend') {
        const cur = magTouch;
        if (!cur || ev.touches?.length > 0) return true;
        magTouch = null;
        magTouching = false;
        return cur.axis === 'y';
      }
      return true;
    },
  });

  function writeScroll(y) {
    const clamped = Math.max(0, Math.min(lenis.limit, y));
    lenis.animate.stop();
    lenis.animatedScroll = lenis.targetScroll = clamped;
    lenis.isScrolling = 'smooth';
    lenis.setScroll(clamped);
    lenis.emit();
  }

  function releaseScroll() {
    if (lenis.isScrolling === 'smooth' && !lenis.animate.isRunning) lenis.isScrolling = false;
  }

  function glideTo(idx, fromRest = false) {
    if (!mapReady) return;
    const lim = Math.max(1, limitPx);
    const curY = lenis.animatedScroll;
    const goalY = sOfSigma(idx) * lim;
    const distIdx = Math.abs(sigmaOfS(curY / lim) - idx);
    const dur = caps.reducedMotion
      ? MAGNET_CFG.reducedGlide
      : Math.min(MAGNET_CFG.settleFull, MAGNET_CFG.settleMin + (MAGNET_CFG.settleFull - MAGNET_CFG.settleMin) * Math.min(1, distIdx)) +
        0.25 * Math.max(0, distIdx - 1);
    magGlide = { to: idx, w: 6.64 / dur, e: curY - goalY, v: fromRest ? 0 : magV };
    magIndex = idx;
    magState = 'glide';
    magSrc = null;
    lenis.animate.stop();
  }

  function decideStop(y, v) {
    const lim = Math.max(1, limitPx);
    const n = stops.length - 1;
    const lookY = Math.max(0, Math.min(lim, y + v * MAGNET_CFG.look));
    const a = sigmaOfS(lookY / lim);
    const d = Math.abs(v) > 1 ? Math.sign(v) : magLastDir;
    const seg = Math.max(0, Math.min(n - 1, Math.floor(a)));
    const frac = a - seg;
    let targetIdx;
    if (magSrc === 'touch') {
      targetIdx = d > 0 ? (frac > MAGNET_CFG.commit ? seg + 1 : seg) : frac < 1 - MAGNET_CFG.commit ? seg : seg + 1;
    } else {
      const p0 = sOfSigma(seg) * lim;
      const p1 = sOfSigma(seg + 1) * lim;
      const thresh = Math.min(MAGNET_CFG.commitPx, 0.45 * (p1 - p0));
      targetIdx = d > 0 ? (lookY - p0 >= thresh ? seg + 1 : seg) : p1 - lookY >= thresh ? seg : seg + 1;
    }
    return Math.max(0, Math.min(n, targetIdx));
  }

  const onKeyDown = (e) => {
    if (!KEY_NAV.has(e.key) || e.metaKey || e.ctrlKey || e.altKey || locked || !mapReady) return;
    e.preventDefault();
    const maxIdx = stops.length - 1;
    if (e.key === 'Home') {
      glideTo(0);
      return;
    }
    if (e.key === 'End') {
      glideTo(maxIdx);
      return;
    }
    const up = e.key === 'ArrowUp' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey);
    const cur = magState === 'glide' && magGlide ? magGlide.to : up ? Math.ceil(sigmaS - 0.002) : Math.floor(sigmaS + 0.002);
    glideTo(Math.max(0, Math.min(maxIdx, cur + (up ? -1 : 1))));
  };

  const onResize = () => {
    needsMeasure = true;
    resizeAt = performance.now();
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResize);
  setProxyHeight();

  return {
    lenis,
    get progress() {
      return progress;
    },
    get target() {
      return target;
    },
    get sigma() {
      return sigma;
    },
    get sigmaS() {
      return sigmaS;
    },
    get dir() {
      return dir;
    },
    get moving() {
      return moving;
    },
    get settled() {
      return settled;
    },
    get settledIndex() {
      return settledIndex;
    },
    get settledSince() {
      return settledSince;
    },
    get mapReady() {
      return mapReady;
    },
    get stopCount() {
      return stops.length;
    },
    sigmaOfKind(kind, chapter) {
      return stops.findIndex((s) => s.kind === kind && (chapter == null || s.chapter === chapter));
    },
    crossingOfT(t) {
      if (!stops.length) return null;
      for (let i = 0; i < kinds.length; i++) {
        if (kinds[i] !== 'block') continue;
        const t0 = stops[i].t;
        const t1 = stops[i + 1].t;
        if (t >= t0 && t <= t1) {
          return { seg: i, u: (t - t0) / Math.max(1e-6, t1 - t0) };
        }
      }
      return null;
    },
    unlock() {
      locked = false;
      lenis.start();
    },
    lock() {
      locked = true;
      lenis.scrollTo(0, { immediate: true, force: true });
      lenis.stop();
    },
    update({ now, delta, waterline, fish }) {
      lenis.raf(now);
      const dt = Math.min(Math.max(delta, 0), 100) / 1000;

      if (!mapReady && buildStopList()) {
        setProxyHeight();
        lenis.resize();
      }

      if (locked) {
        if (Math.abs(lenis.animatedScroll) > 0.5) lenis.scrollTo(0, { immediate: true, force: true });
        magGlide = null;
        magTouch = null;
        magTouching = false;
        magState = 'idle';
        sigma = sigmaS = progress = target = 0;
        return;
      }

      if (!mapReady) return;

      if (magState === 'idle') {
        lenis.resize();
        writeScroll(0);
        magPrevY = lenis.animatedScroll;
        magV = 0;
        magLastMove = now;
        magState = 'rest';
        magIndex = 0;
        releaseScroll();
      } else {
        if (needsMeasure && now - resizeAt > 150) {
          needsMeasure = false;
          const prevSig = sigmaS;
          setProxyHeight();
          lenis.resize();
          if (magState !== 'free') {
            writeScroll(sOfSigma(magState === 'glide' ? prevSig : magIndex) * limitPx);
          }
          magPrevY = lenis.animatedScroll;
        }

        const y = lenis.animatedScroll;
        if (dt > 0) magV += ((y - magPrevY) / dt - magV) * Math.min(1, dt * 20);
        if (Math.abs(y - magPrevY) > 0.01) {
          magLastMove = now;
          magLastDir = Math.sign(y - magPrevY);
          if (magState === 'rest' && magSrc === null) {
            magState = 'free';
            magSrc = 'native';
          }
        }
        magPrevY = y;

        if (magState === 'glide' && magGlide) {
          const g = magGlide;
          const goalY = sOfSigma(g.to) * limitPx;
          const a = Math.exp(-g.w * dt);
          const r = g.v + g.w * g.e;
          g.e = (g.e + r * dt) * a;
          g.v = (g.v - g.w * r * dt) * a;
          if (Math.abs(g.e) < 0.5 && Math.abs(g.v) < 20) {
            writeScroll(goalY);
            magGlide = null;
            magState = 'rest';
            magIndex = g.to;
            magSrc = null;
            magPrevY = lenis.animatedScroll;
            releaseScroll();
          } else {
            writeScroll(goalY + g.e);
          }
        } else {
          const lim = Math.max(1, limitPx);
          const l = lim / totalWeight;
          const curSig = sigmaOfS(y / lim);
          const nearIdx = Math.round(curSig);
          const legW = (weights[Math.max(0, Math.min(weights.length - 1, Math.floor(curSig)))] || 1) * l;
          const onStop = Math.abs(curSig - nearIdx) * legW < 0.75;

          let wantSettle = false;
          if (!magTouching) {
            if (magSrc === 'wheel') wantSettle = now - magLastWheel >= MAGNET_CFG.idleWheel;
            else if (magSrc === 'touch') wantSettle = Math.abs(magV) / legW < MAGNET_CFG.idleV;
            else wantSettle = now - magLastMove >= (magSrc === 'native' ? MAGNET_CFG.idleNative : 0);
          }

          if (wantSettle) {
            if (onStop && Math.abs(magV) < 30) {
              if (magState !== 'rest' || magIndex !== nearIdx) {
                if (Math.abs(y - sOfSigma(nearIdx) * lim) > 0.01) writeScroll(sOfSigma(nearIdx) * lim);
                magState = 'rest';
                magIndex = nearIdx;
                magSrc = null;
                magPrevY = lenis.animatedScroll;
                releaseScroll();
              }
            } else if (!(onStop && magState === 'rest')) {
              glideTo(decideStop(y, magV));
            }
          }
        }
      }

      // Tick free smoothing with surface breath cap
      const frac = clamp01(lenis.animatedScroll / limitPx);
      sigmaS = sigmaOfS(frac);
      const smoothK = 1 - Math.pow(0.9, dt * 60);
      let dSig = (sigmaS - sigma) * smoothK;
      let cap = FREE_CFG.cap;
      const surf = caps.reducedMotion ? null : getSurfaceLut(waterline);
      const camY = cameraRig.instance.position.y;
      const diffSig = sigmaS - sigma;

      if (surf && Math.abs(diffSig) > 0.001 && sigma > stops.length - 2.3) {
        const p = (surf.uOfY(camY) - surf.uc) * Math.sign(diffSig);
        const env = smoothstep(p, -FREE_CFG.surfaceIn, -FREE_CFG.surfaceFull) * (1 - smoothstep(p, 0.08, FREE_CFG.surfaceOut));
        if (env > 0) cap += (Math.min(FREE_CFG.surfaceCap, cap) - cap) * env;
      }

      if (surf && Math.abs(diffSig) > 0.001 && fish?.poolTrip && fish.group?.visible && fish.poolDown === diffSig > 0) {
        const dSign = Math.sign(diffSig);
        const h = waterline.heightLab(fish.S.pos) * dSign;
        if (!fishHoldState || fishHoldState.dir !== dSign) {
          fishHoldState = { dir: dSign, h, v: 12, crossed: h > 0 ? -1 : now / 1000 - 10, held: 0, cap };
        } else if (dt > 0) {
          fishHoldState.v += ((fishHoldState.h - h) / dt - fishHoldState.v) * Math.min(1, dt * 6);
          if (fishHoldState.h > 0 && h <= 0) fishHoldState.crossed = now / 1000;
          else if (h > 0) fishHoldState.crossed = -1;
          fishHoldState.h = h;
        }
        const rem = (stops.length - 2 + surf.uc - sigma) * dSign;
        if (rem > 0 && rem < FREE_CFG.fishRange) {
          const timeToCross = (h > 0 ? h / Math.max(6, fishHoldState.v) : fishHoldState.crossed - now / 1000) + FREE_CFG.fishLead;
          let targetCap = cap;
          if (timeToCross > 0) {
            const c = Math.max(FREE_CFG.fishHoldMin, rem / timeToCross);
            if (c < cap) targetCap = cap + (c - cap) * smoothstep(rem, FREE_CFG.fishRange, 0.6 * FREE_CFG.fishRange);
          }
          fishHoldState.cap += (targetCap - fishHoldState.cap) * Math.min(1, dt * 8);
          if (fishHoldState.cap < cap) {
            fishHoldState.held += dt;
            cap = Math.min(cap, fishHoldState.cap * (1 + 4 * Math.max(0, fishHoldState.held - FREE_CFG.fishHoldMax)));
          }
        }
      } else {
        fishHoldState = null;
      }

      const maxStep = cap * dt;
      if (maxStep > 0) dSig = maxStep * Math.tanh(dSig / maxStep);

      const prevSig = sigma;
      sigma += dSig;
      if (Math.abs(sigmaS - sigma) < 1e-4) sigma = sigmaS;
      progress = tOfSigma(sigma, waterline);
      target = tOfSigma(sigmaS, waterline);

      const instSpeed = dt > 0 ? (sigma - prevSig) / dt : 0;
      speed += (instSpeed - speed) * Math.min(1, dt * 20);
      const absSpeed = Math.abs(speed);
      if (moving ? absSpeed < FREE_CFG.moveOff : absSpeed > FREE_CFG.moveOn) moving = !moving;
      if (absSpeed > 0.02) dir = Math.sign(speed);

      const roundIdx = Math.round(sigma);
      const isStill = Math.abs(sigma - roundIdx) < 0.003 && Math.abs(sigmaS - sigma) < 0.003 && absSpeed < 0.02;
      if (!isStill) stillSince = now;
      const nowSettled = isStill && now - stillSince >= FREE_CFG.settleMs;
      if (nowSettled && (!settled || settledIndex !== roundIdx)) settledSince = now;
      settled = nowSettled;
      settledIndex = nowSettled ? roundIdx : -1;
    },
    dispose() {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      lenis.destroy();
    },
  };
}
