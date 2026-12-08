import * as THREE from 'three';

const SURFACE_Y = -108;
const TILT_RAD = 0.14;
const PIVOT_Z = -105;
const LIVE_MARGIN = 0.022;
const LAB_SCALE = 2.29;
const MAX_RINGS = 4;
const RING_LIFE = 5;
const WAKE_PTS = 12;
const CUT_BY_TIER = {
  high: 0,
  mid: 0,
  low: 0,
  mobileMid: 1,
  mobileLow: 0,
};

const WAKE_LIFE = 1.8;
const WAKE_RATE = 40;
const WAKE_HIST = 80;
const WAKE_EPS = 0.002;

function wakeHalfWidth(age01) {
  return 0.007 + (0.046 - 0.007) * Math.sqrt(age01);
}

function segmentReach(a0, a1) {
  const env = Math.pow(Math.max(1 - a0, 0), 1.8);
  return env > WAKE_EPS ? wakeHalfWidth(a1) * (0.9 + Math.sqrt(Math.log(env / WAKE_EPS))) : 0;
}

export const WATERLINE_RING_GLSL = /* glsl */ `
  uniform float uWaterTime;
  uniform vec4 uRing[${MAX_RINGS}];
  uniform vec2 uRingE[${MAX_RINGS}];

  vec3 ringHN(vec2 x) {
    vec3 r3 = vec3(0.0);
    for (int k = 0; k < ${MAX_RINGS}; k++) {
      vec2 E = uRingE[k];
      if (E.x <= 0.0) continue;
      vec4 R = uRing[k];
      vec2 dx = x - R.xy;
      float r = length(dx) + 1e-4;
      float u = r - (uWaterTime - R.z) * 3.0;
      if (abs(u) > 2.6 && r > 3.5) continue;
      float env = E.x * exp(-u * u / 0.64);
      r3.x += env * sin(u * 5.5);
      r3.yz += env * (-2.0 * u / 0.64 * sin(u * 5.5) + 5.5 * cos(u * 5.5)) * dx / r;
      float dim = E.y * exp(-r * r / 1.4);
      r3.x -= dim;
      r3.yz += dim * (2.0 / 1.4) * dx;
    }
    return r3;
  }

  float ringH(vec2 x) {
    float h = 0.0;
    for (int k = 0; k < ${MAX_RINGS}; k++) {
      vec2 E = uRingE[k];
      if (E.x <= 0.0) continue;
      vec4 R = uRing[k];
      float r = length(x - R.xy) + 1e-4;
      float u = r - (uWaterTime - R.z) * 3.0;
      if (abs(u) > 2.6 && r > 3.5) continue;
      h += E.x * exp(-u * u / 0.64) * sin(u * 5.5) - E.y * exp(-r * r / 1.4);
    }
    return h;
  }
`;

export function createWaterline({ sizes, caps }) {
  const motion = caps?.reducedMotion ? 0 : 1;
  const tierKey = caps?.isMobile
    ? caps.tier === 'low'
      ? 'mobileLow'
      : 'mobileMid'
    : caps?.tier || 'mid';
  const cut = CUT_BY_TIER[tierKey] ?? 0;
  const wakePts = cut >= 2 ? 8 : WAKE_PTS;

  const plane = new THREE.Matrix4().compose(
    new THREE.Vector3(0, SURFACE_Y, PIVOT_Z),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -TILT_RAD),
    new THREE.Vector3(1, 1, 1)
  );
  const inv = plane.clone().invert();
  const rotInv = new THREE.Matrix3().setFromMatrix4(inv);

  const tmpPos = new THREE.Vector3();
  const tmpLook = new THREE.Vector3();
  const tmpV = new THREE.Vector3();

  let crossT = -1;
  let live = false;
  let clock = 0;
  let camCrossT = -99;
  let camSide = 0;
  let quietUntil = -1;

  const ring2 = { at: -1, x: 0, z: 0 };
  let ringIdx = 0;
  const rings = Array.from({ length: MAX_RINGS }, () => new THREE.Vector4(0, 0, -99, 0));
  const ringE = Array.from({ length: MAX_RINGS }, () => new THREE.Vector2());

  const post = {
    frontReach: 0.9,
    ringOn: 0,
    disp: 1,
    cross: 0,
    swim: 0,
    wakeOn: 0,
    wakeN: 0,
    wakeRaw: 0,
    wake: Array.from({ length: WAKE_PTS }, () => new THREE.Vector4()),
    wakeSeg: Array.from({ length: WAKE_PTS - 1 }, () => new THREE.Vector4()),
    wakeBox: new THREE.Vector4(),
  };

  const wkP = Array.from({ length: WAKE_HIST }, () => new THREE.Vector3());
  const wkT = new Float64Array(WAKE_HIST).fill(-99);
  let wkHead = 0;
  let wkCount = 0;
  let wkAcc = 0;
  let wkLive = false;
  let wkFed = false;
  const wkTail = new THREE.Vector3();
  const wkProj = new THREE.Vector3();

  function toLab(world, out) {
    return out.copy(world).applyMatrix4(inv).divideScalar(LAB_SCALE);
  }

  function planeYAt(z) {
    return SURFACE_Y + Math.tan(TILT_RAD) * (z - PIVOT_Z);
  }

  function heightLab(world) {
    return toLab(world, tmpV).y;
  }

  function dropRing(x, z, amp) {
    if (!motion) return;
    tmpV.set(x, planeYAt(z), z);
    toLab(tmpV, tmpV);
    rings[ringIdx].set(tmpV.x, tmpV.z, clock, amp);
    ringIdx = (ringIdx + 1) % MAX_RINGS;
  }

  function resolveCrossT(cameraRig) {
    if (!cameraRig?.getFooterStartT) return;
    const startT = cameraRig.getFooterStartT();
    if (startT >= 1) return;
    let prev = null;
    for (let s = startT; s <= 1.0001; s += 0.002) {
      cameraRig.samplePose(Math.min(s, 1), tmpPos, tmpLook);
      const diff = tmpPos.y - planeYAt(tmpPos.z);
      if (prev !== null && prev > 0 && diff <= 0) {
        crossT = s;
        return;
      }
      prev = diff;
    }
  }

  function spawnCrossingVeil(cam, cameraRig, fish) {
    const bubbles = fish?.bubbles;
    if (!bubbles || !cam) return;
    cam.updateMatrixWorld();
    const e = cam.matrixWorld.elements;
    const rx = e[0];
    const ry = e[1];
    const rz = e[2];
    const ux = e[4];
    const uy = e[5];
    const uz = e[6];
    const fx = -e[8];
    const fy = -e[9];
    const fz = -e[10];
    const halfTan = Math.tan(THREE.MathUtils.degToRad((cam.fov || 35) / 2));
    const vyBase = (cameraRig?.vy || 0) * 0.25;

    for (let i = 0; i < 22; i++) {
      const dist = (3 + Math.random() * 6) * LAB_SCALE;
      const halfH = halfTan * dist;
      const halfW = halfH * (cam.aspect || sizes.width / Math.max(1, sizes.height));
      const dx = (Math.random() * 2 - 1) * halfW * 0.9;
      const dy = (Math.random() * 2 - 1) * halfH * 0.8;
      bubbles.spawn(
        cam.position.x + fx * dist + rx * dx + ux * dy,
        cam.position.y + fy * dist + ry * dx + uy * dy,
        cam.position.z + fz * dist + rz * dx + uz * dy,
        (Math.random() - 0.5) * 0.4 * LAB_SCALE,
        vyBase + Math.random() * 0.6 * LAB_SCALE,
        (Math.random() - 0.5) * 0.4 * LAB_SCALE,
        (0.008 + Math.random() * 0.026) * LAB_SCALE,
        1.2 + Math.random() * 1.0
      );
    }
  }

  function wkIdx(ageIndex) {
    return (wkHead - 1 - ageIndex + WAKE_HIST * 2) % WAKE_HIST;
  }

  function stepWake(cam, dt) {
    if (wkFed) {
      if (!wkLive) {
        wkCount = 0;
        wkAcc = 0;
        wkLive = true;
      }
      wkAcc += dt;
      if (wkCount === 0 || wkAcc >= 1 / WAKE_RATE) {
        wkAcc = Math.max(0, wkAcc - 1 / WAKE_RATE);
        wkP[wkHead].copy(wkTail);
        wkT[wkHead] = clock;
        wkHead = (wkHead + 1) % WAKE_HIST;
        wkCount = Math.min(WAKE_HIST, wkCount + 1);
      }
    } else {
      wkLive = false;
    }

    post.wakeN = 0;
    post.wakeRaw = 0;

    const headAge = wkLive ? 0 : wkCount ? clock - wkT[wkIdx(0)] : 99;
    if (wkCount < 2 || headAge >= WAKE_LIFE) return;

    let searchIdx = 0;
    let count = 0;
    for (let i = 0; i < wakePts; i++) {
      const age = headAge + ((WAKE_LIFE - headAge) * i) / (wakePts - 1);
      if (i === 0 && wkLive) {
        wkProj.copy(wkTail);
      } else {
        const targetT = clock - age;
        while (searchIdx < wkCount - 1 && wkT[wkIdx(searchIdx)] > targetT) {
          searchIdx++;
        }
        const i0 = wkIdx(searchIdx);
        const i1 = wkIdx(Math.max(0, searchIdx - 1));
        if (wkT[i0] > targetT) break;
        const span = wkT[i1] - wkT[i0];
        const frac = span > 1e-6 ? THREE.MathUtils.clamp((targetT - wkT[i0]) / span, 0, 1) : 0;
        wkProj.copy(wkP[i0]).lerp(wkP[i1], frac);
      }

      wkProj.project(cam);
      if (!(wkProj.z <= 1) || !(Math.abs(wkProj.x) < 3 && Math.abs(wkProj.y) < 3)) break;
      post.wake[count].set(wkProj.x * 0.5 + 0.5, wkProj.y * 0.5 + 0.5, Math.min(1, age / WAKE_LIFE), 0);
      count++;
    }

    post.wakeN = count;
    post.wakeRaw = count;

    const aspect = cam.aspect || sizes.width / Math.max(1, sizes.height);
    let minX = 9;
    let minY = 9;
    let maxX = -9;
    let maxY = -9;
    for (let i = 1; i < count; i++) {
      const a = post.wake[i - 1];
      const b = post.wake[i];
      b.w = a.w + Math.hypot((b.x - a.x) * aspect, b.y - a.y);
      const r = segmentReach(a.z, b.z);
      const seg = post.wakeSeg[i - 1];
      if (r <= 0) {
        seg.set(9, 9, -9, -9);
        continue;
      }
      seg.set(
        Math.min(a.x, b.x) - r / aspect,
        Math.min(a.y, b.y) - r,
        Math.max(a.x, b.x) + r / aspect,
        Math.max(a.y, b.y) + r
      );
      minX = Math.min(minX, seg.x);
      minY = Math.min(minY, seg.y);
      maxX = Math.max(maxX, seg.z);
      maxY = Math.max(maxY, seg.w);
    }

    let firstVis = -1;
    let lastVis = -1;
    for (let i = 0; i < count - 1; i++) {
      const s = post.wakeSeg[i];
      if (s.x < 1 && s.z > 0 && s.y < 1 && s.w > 0) {
        if (firstVis < 0) firstVis = i;
        lastVis = i;
      }
    }
    if (firstVis < 0) {
      post.wakeN = 0;
      return;
    }
    if (firstVis > 0) {
      for (let i = firstVis; i <= lastVis + 1; i++) {
        post.wake[i - firstVis].copy(post.wake[i]);
      }
      for (let i = firstVis; i <= lastVis; i++) {
        post.wakeSeg[i - firstVis].copy(post.wakeSeg[i]);
      }
    }
    post.wakeN = lastVis - firstVis + 2;
    post.wakeBox.set(minX, minY, maxX, maxY);
  }

  return {
    surfaceY: SURFACE_Y,
    rotInv,
    rings,
    ringE,
    post,
    get clock() {
      return clock;
    },
    get live() {
      return live;
    },
    get quietNow() {
      return clock < quietUntil;
    },
    toLab,
    planeYAt,
    heightLab,
    dropRing,
    quiet(sec) {
      quietUntil = clock + sec;
      for (const r of rings) r.set(0, 0, -99, 0);
      ring2.at = -1;
      wkT.fill(-99);
      wkCount = 0;
      wkLive = false;
      camCrossT = -99;
      camSide = 0;
    },
    fishCross(x, z) {
      dropRing(x, z, 1.3);
      ring2.at = clock + 0.28;
      ring2.x = x;
      ring2.z = z;
    },
    feedWake(pos) {
      if (!motion) return;
      wkTail.copy(pos);
      wkFed = true;
    },
    crossEnvelope(progress) {
      if (!motion || crossT < 0) return 0;
      const d = (progress - crossT) / 0.012;
      return Math.exp(-d * d);
    },
    update({ elapsed, progress, cameraRig, fish }) {
      clock = elapsed * 0.001;
      wkFed = false;
      const footT = cameraRig?.getFooterStartT ? cameraRig.getFooterStartT() : 1;
      const isLiveWindow = footT < 1 && progress >= footT + LIVE_MARGIN;
      if (isLiveWindow && crossT < 0) resolveCrossT(cameraRig);
      live = Boolean(motion && isLiveWindow);

      const cam = cameraRig?.instance;
      if (live && cam) {
        const side = heightLab(cam.position) < 0 ? -1 : 1;
        if (camSide && side !== camSide && clock >= quietUntil) {
          dropRing(cam.position.x, cam.position.z + 1.5 * LAB_SCALE, 1.5);
          camCrossT = clock;
          spawnCrossingVeil(cam, cameraRig, fish);
        }
        camSide = side;
      } else {
        camSide = 0;
      }

      if (ring2.at > 0 && clock >= ring2.at) {
        dropRing(ring2.x, ring2.z, 0.6);
        ring2.at = -1;
      }
    },
    updatePost(cam, dt) {
      if (!motion || !cam) {
        post.ringOn = 0;
        post.cross = 0;
        post.swim = 0;
        post.wakeOn = 0;
        post.wakeN = 0;
        return;
      }
      post.disp = cut >= 1 ? 0 : 1;
      stepWake(cam, dt);

      let anyRing = 0;
      for (let i = 0; i < MAX_RINGS; i++) {
        const r = rings[i];
        const age = clock - r.z;
        const active = r.w > 0 && age >= 0 && age <= RING_LIFE;
        if (active) anyRing = 1;
        ringE[i].set(
          active ? r.w * 0.32 * Math.exp(-0.75 * age) : 0,
          active ? r.w * 0.4 * Math.exp(-3 * age) : 0
        );
      }
      post.ringOn = anyRing;

      let ampSum = 0;
      for (const e of ringE) ampSum += e.x + e.y;
      post.frontReach = 0.45 + 0.057 + 0.35 * ampSum;
      post.cross = live ? 1 - THREE.MathUtils.smoothstep(Math.abs(heightLab(cam.position)), 0.4, 2.6) : 0;

      const sinceCross = clock - camCrossT;
      post.swim =
        cut < 3 && sinceCross >= 0 && sinceCross < 2
          ? THREE.MathUtils.smoothstep(sinceCross, 0, 0.15) * Math.exp(-sinceCross / 0.55)
          : 0;
      post.wakeOn = post.wakeN > 1 ? 1 : 0;
    },
    dispose() {},
  };
}
