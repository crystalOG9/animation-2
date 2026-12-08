import * as THREE from 'three';
import { LAYERS, PALETTE, lerp, setVolumetricBlend } from './utils.js';

const SNOW_BOX = new THREE.Vector3(64, 44, 64);
const LENS_BOX = new THREE.Vector3(8, 6, 5.6);
const SNOW_COUNTS = { high: 6000, mid: 4000, low: 3000 };
const LENS_COUNTS = { desktop: 48, mobile: 28 };
const DUST_BOUNDS = { xMin: -16, xMax: 16, yMin: -95, yMax: 12, zMin: -140, zMax: 18 };

const SNOW_VERT = /* glsl */ `
  uniform float uTime, uMotion, uFall, uSwirl, uShutter, uLmax, uLr, uEnergy, uSize, uPixelRatio, uMaxPx;
  uniform float uNA, uNB, uFA, uFB, uAspect, uShaftK;
  uniform vec3 uCamPos, uSnowCam, uBox, uOff, uVel;
  uniform vec2 uRes, uSun;
  uniform vec4 uB[10];
  attribute vec3 aOffset;
  attribute float aScale, aPhase;
  varying vec2 vQ;
  varying float vL, vR, vA, vBoost;

  void main() {
    float t = uTime * 0.001 * uMotion;
    vQ = vec2(0.0); vL = 0.0; vR = 1.0; vA = 0.0; vBoost = 0.0;

    vec3 p = aOffset;
    p.y -= t * uFall;
    p.x += sin(t * 0.21 + aPhase) * 1.4 * uSwirl;
    p.z += sin(t * 0.16 + aPhase * 2.1) * 1.4 * uSwirl;
    vec3 rel = fract((p - uSnowCam - uOff) / uBox + 0.5) - 0.5;
    vec3 world = uCamPos + uOff + rel * uBox;

    vec4 mv = viewMatrix * vec4(world, 1.0);
    float vz = -mv.z;
    if (vz < 0.25) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }

    vec4 hc = projectionMatrix * mv;
    vec2 suv = hc.xy / hc.w * 0.5 + 0.5;
    vec2 hp = suv * uRes;
    vec2 d = vec2(0.0);
    vec4 mt = viewMatrix * vec4(world + uVel * uShutter, 1.0);
    if (-mt.z > 0.25) {
      vec4 tc = projectionMatrix * mt;
      d = (tc.xy / tc.w * 0.5 + 0.5) * uRes - hp;
    }
    float L = length(d);
    vec2 dir = L > 1e-3 ? d / L : vec2(0.0, -1.0);

    float boost = 0.0;
    if (uShaftK > 0.0) {
      vec2 sp = (suv - uSun) * vec2(uAspect, 1.0);
      float sa = atan(sp.y, sp.x);
      float iw = 1.0 / (1.0 + 0.9 * max(length(sp) - 1.55, 0.0));
      float acc = 0.0;
      for (int i = 0; i < 10; i++) {
        vec4 b = uB[i];
        float q = (sa - b.x) * b.y * iw;
        if (abs(q) > 3.0) continue;
        acc += b.z * exp(-q * q) * smoothstep(b.w, 0.94, suv.y);
      }
      boost = min(1.4, acc * uShaftK);
    }
    vBoost = boost;

    float ps = min(uSize * aScale * uPixelRatio * (14.0 / vz), uMaxPx) * (1.0 + 0.35 * boost);
    float fl = 1.5 * uPixelRatio;
    float sf = clamp(ps / fl, 0.0, 1.0);
    ps = max(ps, fl);
    float r = ps * 0.5;
    L = min(L, min(uLmax, uLr * r));
    vec2 n = vec2(-dir.y, dir.x);
    float along = mix(-r, L + r, position.x * 0.5 + 0.5);
    float across = position.y * r;
    vec2 ndc = (hp + dir * along + n * across) / uRes * 2.0 - 1.0;
    gl_Position = vec4(ndc * hc.w, hc.z, hc.w);
    vQ = vec2(along, across);
    vL = L;
    vR = r;
    float energy = pow(1.0 / (1.0 + 0.64 * L / r), uEnergy);
    vA = smoothstep(uNA, uNB, vz) * (1.0 - smoothstep(uFA, uFB, vz)) * sf * sf * energy;
  }
`;

const SNOW_FRAG = /* glsl */ `
  uniform vec3 uColor, uLitColor;
  uniform float uOpacity, uSoft, uRim;
  varying vec2 vQ;
  varying float vL, vR, vA, vBoost;

  void main() {
    float u = vQ.x;
    float dist = length(vec2(u - clamp(u, 0.0, vL), vQ.y));
    float a = smoothstep(vR, vR * uSoft, dist);
    a *= 1.0 - uRim + uRim * smoothstep(0.45 * vR, 0.95 * vR, dist);
    float s = vL > 0.5 ? clamp(u / vL, 0.0, 1.0) : 0.0;
    a *= (1.0 - 0.75 * s * s) / mix(1.0, 0.75, vL / (vL + 2.0 * vR));
    a *= vA * uOpacity * (1.0 + 1.4 * vBoost);
    if (a < 0.0015) discard;
    gl_FragColor = vec4(mix(uColor, uLitColor, min(vBoost, 1.0)), a);
  }
`;

const DUST_VERT = /* glsl */ `
  uniform float uTime, uSize, uPixelRatio, uMaxSize, uMinDist, uSway, uSpeed, uFogNear, uFogFar, uCalm;
  attribute float aScale, aPhase;
  varying float vFog, vTwinkle, vVisible;

  void main() {
    float t = uTime * 0.001 * uSpeed;
    float idle = 1.0 - clamp(uCalm, 0.0, 1.0);
    vec3 p = position;
    p.x += sin(t * 0.5 + aPhase) * uSway * idle;
    p.y += sin(t * 0.4 + aPhase * 1.7) * uSway * 0.8 * idle;
    p.z += sin(t * 0.3 + aPhase * 2.3) * uSway * idle;

    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float viewZ = -mv.z;
    gl_Position = projectionMatrix * mv;

    float psize = min(uSize * aScale * uPixelRatio * (15.0 / max(viewZ, 0.1)), uMaxSize);
    float floorPx = 1.5 * uPixelRatio;
    float sizeFade = clamp(psize / floorPx, 0.0, 1.0);
    gl_PointSize = max(psize, floorPx);

    vFog = smoothstep(uFogNear, uFogFar, viewZ);
    vVisible = smoothstep(uMinDist, uMinDist + 6.0, viewZ) * sizeFade * sizeFade;
    vTwinkle = 0.6 + 0.4 * sin(t * 2.0 + aPhase * 6.2831);
  }
`;

const DUST_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vFog, vTwinkle, vVisible;
  void main() {
    float falloff = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
    float alpha = falloff * uOpacity * vTwinkle * vVisible * (1.0 - vFog);
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

function buildSnowGeo(count, box) {
  const offsets = new Float32Array(count * 3);
  const scales = new Float32Array(count);
  const phases = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    offsets[i * 3] = (Math.random() - 0.5) * box.x;
    offsets[i * 3 + 1] = (Math.random() - 0.5) * box.y;
    offsets[i * 3 + 2] = (Math.random() - 0.5) * box.z;
    scales[i] = 0.4 + Math.random();
    phases[i] = Math.random() * Math.PI * 2;
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], 3));
  geo.setIndex([0, 1, 2, 2, 1, 3]);
  geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
  geo.setAttribute('aScale', new THREE.InstancedBufferAttribute(scales, 1));
  geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
  geo.instanceCount = count;
  return geo;
}

function buildSnowMat(box, motion, sizes, cfg) {
  const mat = new THREE.ShaderMaterial({
    vertexShader: SNOW_VERT,
    fragmentShader: SNOW_FRAG,
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uMotion: { value: motion },
      uSwirl: { value: 1 },
      uFall: { value: 0.45 },
      uCamPos: { value: new THREE.Vector3() },
      uSnowCam: { value: new THREE.Vector3() },
      uBox: { value: box },
      uOff: { value: new THREE.Vector3() },
      uVel: { value: new THREE.Vector3() },
      uRes: { value: new THREE.Vector2(1, 1) },
      uShutter: { value: 1 / 60 },
      uLmax: { value: 0 },
      uLr: { value: 4 },
      uEnergy: { value: 0.75 },
      uSize: { value: cfg.size },
      uPixelRatio: { value: sizes.pointRatio ?? sizes.pixelRatio },
      uMaxPx: { value: cfg.maxPx },
      uNA: { value: cfg.fade[0] },
      uNB: { value: cfg.fade[1] },
      uFA: { value: cfg.fade[2] },
      uFB: { value: cfg.fade[3] },
      uB: { value: Array.from({ length: 10 }, () => new THREE.Vector4()) },
      uSun: { value: new THREE.Vector2() },
      uAspect: { value: 1 },
      uShaftK: { value: 0 },
      uColor: { value: new THREE.Color('#aebccf') },
      uLitColor: { value: new THREE.Color(PALETTE.surfaceLight) },
      uOpacity: { value: 0 },
      uSoft: { value: cfg.soft },
      uRim: { value: cfg.rim },
    },
  });
  setVolumetricBlend(mat);
  return mat;
}

export function createMarineSnow({ scene, caps, sizes }) {
  const motion = caps.reducedMotion ? 0 : 1;
  const snowCount = SNOW_COUNTS[caps.tier] ?? SNOW_COUNTS.high;
  const snowGeo = buildSnowGeo(SNOW_COUNTS.high, SNOW_BOX);
  snowGeo.instanceCount = snowCount;
  const snowMat = buildSnowMat(SNOW_BOX, motion, sizes, {
    size: 4.5,
    maxPx: 20,
    fade: [2, 7, 34, 56],
    soft: 0.16,
    rim: 0,
  });
  const points = new THREE.Mesh(snowGeo, snowMat);
  points.frustumCulled = false;
  points.layers.set(LAYERS.VOLUMETRIC);
  scene.add(points);

  let lensGeo = null;
  let lensMat = null;
  let lens = null;
  if (motion) {
    const lensCount = caps.isMobile ? LENS_COUNTS.mobile : LENS_COUNTS.desktop;
    lensGeo = buildSnowGeo(lensCount, LENS_BOX);
    lensMat = buildSnowMat(LENS_BOX, motion, sizes, {
      size: 7,
      maxPx: 120,
      fade: [0.5, 1.1, 3.2, 5],
      soft: 0.72,
      rim: 0.3,
    });
    lens = new THREE.Mesh(lensGeo, lensMat);
    lens.frustumCulled = false;
    lens.layers.set(LAYERS.VOLUMETRIC);
    lens.visible = false;
    scene.add(lens);
  }

  // Suspended underwater dust motes
  const dustCount = Math.round(5000 * (caps.isMobile ? 0.55 : 1));
  const dustPos = new Float32Array(dustCount * 3);
  const dustScale = new Float32Array(dustCount);
  const dustPhase = new Float32Array(dustCount);
  for (let i = 0; i < dustCount; i++) {
    dustPos[i * 3] = lerp(DUST_BOUNDS.xMin, DUST_BOUNDS.xMax, Math.random());
    dustPos[i * 3 + 1] = lerp(DUST_BOUNDS.yMin, DUST_BOUNDS.yMax, Math.random());
    dustPos[i * 3 + 2] = lerp(DUST_BOUNDS.zMin, DUST_BOUNDS.zMax, Math.random());
    dustScale[i] = 0.5 + Math.random();
    dustPhase[i] = Math.random() * Math.PI * 2;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  dustGeo.setAttribute('aScale', new THREE.BufferAttribute(dustScale, 1));
  dustGeo.setAttribute('aPhase', new THREE.BufferAttribute(dustPhase, 1));

  const dustMat = new THREE.ShaderMaterial({
    vertexShader: DUST_VERT,
    fragmentShader: DUST_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
    uniforms: {
      uTime: { value: 0 },
      uSize: { value: 9 },
      uMaxSize: { value: 30 },
      uMinDist: { value: 10 },
      uOpacity: { value: 0.5 },
      uSpeed: { value: 0.7 * motion },
      uSway: { value: 0.6 * motion },
      uCalm: { value: 0 },
      uColor: { value: new THREE.Color(PALETTE.dust) },
      uPixelRatio: { value: sizes.pointRatio ?? sizes.pixelRatio },
      uFogNear: { value: 10000 },
      uFogFar: { value: 20000 },
    },
  });
  const dustPoints = new THREE.Points(dustGeo, dustMat);
  dustPoints.frustumCulled = false;
  scene.add(dustPoints);

  let flow = 0;
  let snowY = null;
  let hasPrev = false;
  const prevPos = new THREE.Vector3();
  const vel = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const parallax = new THREE.Vector3();

  return {
    points,
    lens,
    dustPoints,
    update({ elapsed, delta, progress, depthMetres, camera, atmosphere, lightField, waterline, volumetricRt }) {
      const dt = Math.min(Math.max(delta / 1000, 0), 0.1);
      const cam = camera?.instance;
      const pr = sizes.pointRatio ?? sizes.pixelRatio;

      let vx = 0;
      let vz = 0;
      if (cam) {
        if (snowY == null) snowY = cam.position.y;
        if (motion) {
          const vy = camera.vy || 0;
          flow = 14 * Math.tanh(vy / 14);
          snowY += flow * dt;
          if (hasPrev && dt > 0) {
            const dx = cam.position.x - prevPos.x;
            const dz = cam.position.z - prevPos.z;
            if (Math.abs(dx) < 1 && Math.abs(dz) < 1) {
              vx = 14 * Math.tanh(dx / dt / 14);
              vz = 14 * Math.tanh(dz / dt / 14);
            }
          }
          prevPos.copy(cam.position);
          hasPrev = true;
        } else {
          flow = 0;
          snowY = cam.position.y;
        }
      }
      vel.set(motion ? vx : 0, motion ? flow : 0, motion ? vz : 0);

      let zoneOpacity = 1;
      if (atmosphere) {
        const w = atmosphere.zoneWeights(progress);
        zoneOpacity = w.surface + w.mid * 0.75 + w.abyss * 0.45;
      }

      const shaftK =
        lightField && lightField.shaftGain > 0.002 ? 1.6 * Math.max(0, 1 - (depthMetres || 0) / 1200) : 0;
      const swirl = 1 + (waterline ? waterline.crossEnvelope(progress) : 0);
      const resW = volumetricRt?.width > 1 ? volumetricRt.width : sizes.width * pr * 0.5;
      const resH = volumetricRt?.height > 1 ? volumetricRt.height : sizes.height * pr * 0.5;

      const syncUniforms = (u) => {
        u.uTime.value = elapsed;
        u.uPixelRatio.value = pr;
        u.uSwirl.value = swirl;
        if (cam) {
          u.uCamPos.value.copy(cam.position);
          u.uSnowCam.value.set(cam.position.x, snowY, cam.position.z);
        }
        u.uVel.value.copy(vel);
        u.uRes.value.set(resW, resH);
        u.uLmax.value = 0.05 * resH;
        u.uShaftK.value = shaftK;
        if (shaftK > 0) {
          for (let i = 0; i < 10; i++) {
            u.uB.value[i].set(
              lightField.shaftNow[i * 4],
              lightField.shaftNow[i * 4 + 1],
              lightField.shaftNow[i * 4 + 2],
              lightField.shaftNow[i * 4 + 3]
            );
          }
          u.uSun.value.copy(lightField.material.uniforms.uSun.value);
          u.uAspect.value = lightField.shaftAspect;
        }
      };

      syncUniforms(snowMat.uniforms);
      snowMat.uniforms.uOpacity.value = 0.16 * zoneOpacity * 0.55;

      if (lens && lensMat) {
        const lensOpacity =
          (0.13 / 4.5) * (0.5 + 0.5 * zoneOpacity) * Math.min(1, Math.max(0, (Math.abs(flow) - 3) / 9));
        lens.visible = lensOpacity >= (0.01 * (0.13 / 4.5)) / 0.13;
        if (lens.visible) {
          syncUniforms(lensMat.uniforms);
          lensMat.uniforms.uOpacity.value = lensOpacity;
          if (cam) {
            cam.getWorldDirection(fwd);
            lensMat.uniforms.uOff.value.copy(fwd).multiplyScalar(2.8);
          }
          lensMat.uniforms.uMaxPx.value = 120 * pr;
        }
      }

      // Update dust motes
      const du = dustMat.uniforms;
      du.uTime.value = elapsed;
      du.uPixelRatio.value = pr;
      const fog = scene.fog;
      if (fog?.isFogExp2) {
        const d = Math.max(fog.density, 1e-4);
        du.uFogNear.value = 0.47 / d;
        du.uFogFar.value = 2.15 / d;
      }
      let calm = 0;
      if (motion && camera?.getCalmScale && camera?.getSFramedT) {
        const c0 = camera.getCalmScale();
        const c1 = camera.getSFramedT();
        const r = (progress - c0) / Math.max(0.001, c1 - c0);
        if (r > 0 && r < 1) calm = Math.sin(Math.PI * r);
      }
      du.uCalm.value = Math.max(0, calm);
      if (camera?.getParallaxOffset) {
        camera.getParallaxOffset(parallax, camera.parallaxLayers.bg);
        dustPoints.position.set(parallax.x, parallax.y, 0);
      }
    },
    dispose() {
      scene.remove(points, dustPoints);
      snowGeo.dispose();
      snowMat.dispose();
      dustGeo.dispose();
      dustMat.dispose();
      if (lens) {
        scene.remove(lens);
        lensGeo.dispose();
        lensMat.dispose();
      }
    },
  };
}
