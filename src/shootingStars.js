import * as THREE from 'three';
import { PALETTE } from './utils.js';

const POOL_SIZE = 2;
const TRAIL_SEGMENTS = 16;
const FAR_Z = 85;
const RAND_X_SPAN = 55;
const RAND_Y_MIN = 6;
const RAND_Y_MAX = 36;
const LIFE_MIN = 1.1;
const LIFE_MAX = 1.8;
const ANGLE_MIN_DEG = 25;
const ANGLE_MAX_DEG = 60;
const TRAIL_POWER = 1.6;
const TRIP_TRIGGER_PROGRESS = 0.2;
const TRIP_COOLDOWN_SEC = 3;
const TRIP_FOG_CAP = 0.008;

export function createShootingStars({ scene, caps }) {
  const motion = caps?.reducedMotion ? 0 : 1;
  const speed = 60;
  const trailLength = 14;
  const brightness = 0.8;
  const intervalMin = 4;
  const intervalMax = 12;

  const baseColor = new THREE.Color(PALETTE.shootingStar);
  const head = new THREE.Vector3();
  let nextSpawnAt = -1;
  let tripFiredKey = '';

  const group = new THREE.Group();
  group.frustumCulled = false;

  const pool = [];
  for (let i = 0; i < POOL_SIZE; i++) {
    const geometry = new THREE.BufferGeometry();
    const pos = new Float32Array(TRAIL_SEGMENTS * 3);
    const col = new Float32Array(TRAIL_SEGMENTS * 3);
    const posAttr = new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage);
    const colAttr = new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', posAttr);
    geometry.setAttribute('color', colAttr);

    const material = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      fog: true,
    });

    const line = new THREE.Line(geometry, material);
    line.frustumCulled = false;
    line.visible = false;
    group.add(line);

    const slot = {
      line,
      geometry,
      material,
      posAttr,
      colAttr,
      pos,
      col,
      active: false,
      age: 0,
      life: 1,
      start: new THREE.Vector3(),
      dir: new THREE.Vector3(),
      trip: false,
      savedFogDensity: null,
    };

    line.onBeforeRender = (_renderer, s) => {
      if (slot.trip && s.fog?.isFogExp2 && s.fog.density > TRIP_FOG_CAP) {
        slot.savedFogDensity = s.fog.density;
        s.fog.density = TRIP_FOG_CAP;
      }
    };
    line.onAfterRender = (_renderer, s) => {
      if (slot.savedFogDensity != null) {
        if (s.fog) s.fog.density = slot.savedFogDensity;
        slot.savedFogDensity = null;
      }
    };

    for (let v = 0; v < TRAIL_SEGMENTS; v++) {
      const f = v / (TRAIL_SEGMENTS - 1);
      const w = Math.pow(1 - f, TRAIL_POWER);
      col[v * 3] = baseColor.r * w;
      col[v * 3 + 1] = baseColor.g * w;
      col[v * 3 + 2] = baseColor.b * w;
    }
    colAttr.needsUpdate = true;

    pool.push(slot);
  }

  scene.add(group);

  function randInterval() {
    return THREE.MathUtils.lerp(intervalMin, intervalMax, Math.random());
  }

  function spawn(isTrip, cam) {
    const slot = pool.find((s) => !s.active);
    if (!slot) return false;

    slot.active = true;
    slot.age = 0;
    slot.trip = isTrip;
    slot.life = THREE.MathUtils.lerp(LIFE_MIN, LIFE_MAX, Math.random());

    const angle = THREE.MathUtils.degToRad(THREE.MathUtils.lerp(ANGLE_MIN_DEG, ANGLE_MAX_DEG, Math.random()));
    let sign = Math.random() < 0.5 ? -1 : 1;

    if (isTrip && cam) {
      const halfH = FAR_Z * Math.tan(THREE.MathUtils.degToRad((cam.fov ?? 35) / 2));
      const halfW = halfH * (cam.aspect ?? 1);
      const midX = (Math.random() * 2 - 1) * 0.55 * halfW;
      sign = midX > 0 ? -1 : 1;
      slot.dir.set(sign * Math.cos(angle), -Math.sin(angle), 0).normalize();
      const midY = THREE.MathUtils.lerp(0.15, 0.7, Math.random()) * halfH;
      const travel = speed * slot.life * 0.33;
      slot.start.set(midX - slot.dir.x * travel, midY - slot.dir.y * travel, -FAR_Z);
    } else {
      slot.start.set(
        (Math.random() * 2 - 1) * RAND_X_SPAN,
        THREE.MathUtils.lerp(RAND_Y_MIN, RAND_Y_MAX, Math.random()),
        -FAR_Z
      );
      slot.dir.set(sign * Math.cos(angle), -Math.sin(angle), 0).normalize();
    }

    slot.line.visible = true;
    return true;
  }

  return {
    group,
    update({ elapsed, delta, cameraRig, postprocessing }) {
      const cam = cameraRig?.instance;
      if (!cam) return;

      const tSec = elapsed * 0.001;
      const dt = Math.min(delta * 0.001, 0.05);
      group.visible = true;
      group.position.copy(cam.position);
      group.quaternion.copy(cam.quaternion);

      if (nextSpawnAt < 0) nextSpawnAt = tSec + randInterval();

      const focus = postprocessing?.focus;
      const trip = focus?.moving ? { key: `c${focus.trip}`, p: focus.toward } : null;

      if (motion && trip && trip.p >= TRIP_TRIGGER_PROGRESS && trip.key !== tripFiredKey) {
        tripFiredKey = trip.key;
        const busy = pool.some((s) => s.active);
        if (!busy) {
          spawn(true, cam);
          nextSpawnAt = Math.max(nextSpawnAt, tSec + TRIP_COOLDOWN_SEC);
        }
      }

      if (motion && !trip && tSec >= nextSpawnAt) {
        spawn(false, cam);
        nextSpawnAt = tSec + randInterval();
      }

      for (const slot of pool) {
        if (!slot.active) continue;
        slot.age += dt;
        const frac = slot.age / slot.life;
        if (frac >= 1) {
          slot.active = false;
          slot.line.visible = false;
          slot.material.opacity = 0;
          continue;
        }

        head.copy(slot.start).addScaledVector(slot.dir, speed * slot.age);
        const pos = slot.pos;
        for (let v = 0; v < TRAIL_SEGMENTS; v++) {
          const d = trailLength * (v / (TRAIL_SEGMENTS - 1));
          pos[v * 3] = head.x - slot.dir.x * d;
          pos[v * 3 + 1] = head.y - slot.dir.y * d;
          pos[v * 3 + 2] = head.z - slot.dir.z * d;
        }
        slot.posAttr.needsUpdate = true;

        const env = THREE.MathUtils.smoothstep(frac, 0, 0.12) * (1 - THREE.MathUtils.smoothstep(frac, 0.5, 1));
        slot.material.opacity = brightness * env;
      }
    },
    dispose() {
      scene.remove(group);
      for (const slot of pool) {
        slot.geometry.dispose();
        slot.material.dispose();
      }
    },
  };
}
