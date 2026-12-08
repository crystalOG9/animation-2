import * as THREE from 'three';
import { CAUSTIC_PARS_GLSL, CAUSTIC_PEAK_GAIN } from './caustics.js';
import {
  LAYERS,
  PALETTE,
  clamp01,
  copyMaterialMaps,
  createPlaceholderGeometry,
  getDummyTexture,
  lerp,
  smoothstep,
} from './utils.js';

const HEAD_Z = 0.665;
const TAIL_Z = -1.235;
const LOCAL_LEN = 1.9;
const BASE_LEN = 2.28;
const RADIUS_BODY = 0.666;
const HALF_PI = Math.PI * 0.5;
const PITCH_LIMIT = Math.asin(0.45);
const POOL_PITCH = Math.asin(0.85);
const WORLD_UP = new THREE.Vector3(0, 1, 0);

const SWIM_PARAMS = {
  cruise: 0.35,
  slow: 0.14,
  flee: 1.05,
  sustain: 2.28,
  burst: 2.85,
  ceiling: 3.73,
  accCalm: 0.57,
  accAlert: 3.5,
  accUrg: 4.4,
  accStroke: 14.9,
  brake: 2.19,
  turnCalm: 1.1,
  turnAlert: 2.8,
  turnUrg: 5.2,
  turnStartle: 8,
  angAccCalm: 4,
  angAccAlert: 16,
  angAccUrg: 50,
  angAccStartle: 110,
  turnTravel: 2.3,
  angAccTravel: 9,
  accTravel: 3.07,
};

const DIVE_SPIRAL = {
  th0: 0.6 * Math.PI,
  R0: 1.49,
  Rk: 0.35,
  x0: 0.26,
  z0: -0.44,
  zk: 0.7,
  yDown: -1.05,
  yDownK: 0.7,
  yUp: 0.88,
  yUpK: -0.61,
};

const POOL_SPIRAL = {
  yDown: -2.85,
  yDownK: 2.19,
  yUp: 1.58,
  yUpK: -1.05,
  vMax: 2.85,
  pitch: POOL_PITCH,
  byK: 2,
  byBL: 3,
  take: 0.1,
  restK: 0.85,
  leadK: 1,
  leadMax: 2,
  leadRate: 3,
  frameX: 0.75,
  frameY: 0.85,
  agile: 1.6,
};

const HOVER_FIGURE8 = { long: 0.3, wide: 0.125, speed: 0.15, sway: 0.12, yawMax: 0.436 };
const SCHOOL_LAPS = [
  [0.85, 0.25, 1.4],
  [0.55, 0.08, 0.4],
  [0.28, -0.02, -0.5],
  [0, -0.14, -1.1],
  [-0.55, -0.26, 0.5],
  [-0.36, 0.36, 1.7],
  [0.28, 0.38, 1.8],
  [0.72, -0.38, 1.5],
];
const ESCAPE_ANGLES = [0, 0.6, -0.6, 1.2, -1.2, 1.8, -1.8, 2.4, -2.4];

function createFishUniforms() {
  return {
    uPhase: { value: 0 },
    uAmp: { value: 0.08 },
    uTurn: { value: 0 },
    uWaveK: { value: 1 },
    uFinPhase: { value: 0 },
    uPecAmp: { value: 0.06 },
    uFinAmp: { value: 0.1 },
    uTime: { value: 0 },
    uHeadZ: { value: HEAD_Z },
    uLen: { value: LOCAL_LEN },
    uFx: { value: 1 },
    uFrozen: { value: 0 },
    uClipOn: { value: 0 },
    uClipP: { value: new THREE.Vector3() },
    uClipN: { value: new THREE.Vector3(0, 0, 1) },
    uCaus: { value: 0 },
    uPocket: { value: 0 },
    uKeyDir: { value: new THREE.Vector3(0, 1, 0) },
    uRimCol: { value: new THREE.Color(PALETTE.fresnel) },
    uCausCol: { value: new THREE.Color('#e8f4ff') },
  };
}

function patchFishMaterial(mat, uniforms, causticsUniforms, envIntensity) {
  mat.vertexColors = false;
  mat.metalness = 0;
  mat.metalnessMap = null;
  mat.roughness = 0.62;
  mat.envMapIntensity = envIntensity;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.uniforms.uCaustic = causticsUniforms.uCaustic;
    shader.uniforms.uCausticTime = causticsUniforms.uCausticTime;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aFin;
        uniform float uPhase, uAmp, uTurn, uWaveK, uFinPhase, uPecAmp, uFinAmp, uTime, uHeadZ, uLen;
        varying vec3 vWPos;
        varying float vFinMask;
        vec3 finOffset(vec3 p, out float n) {
          n = clamp((uHeadZ - p.z) / uLen, 0.0, 1.0);
          float fin = aFin.r, flex = aFin.g, reg = floor(aFin.b * 3.0 + 0.5);
          float k = 6.2831853 * uWaveK;
          vec3 o = vec3(0.0);
          float tail = step(reg, 0.5) * fin;
          o.x += tail * flex * uFinAmp * sin(k * n - uPhase - flex * 2.4);
          o.y += tail * flex * 0.035 * sin(uTime * 2.1 - n * 7.0 + p.x * 5.0);
          o.x += tail * flex * 0.02 * sin(uTime * 3.3 + p.y * 6.0);
          float dors = step(0.5, reg) * step(reg, 1.5) * fin;
          o.x += dors * flex * (0.10 + uFinAmp * 0.6) * sin(k * n - uPhase - 1.1 - flex * 2.0);
          o.z += dors * flex * 0.03 * sin(uTime * 1.7 + p.y * 4.0);
          float pec = step(1.5, reg) * step(reg, 2.5) * fin;
          float side = sign(p.x + 1e-4);
          float ph = uFinPhase + (side > 0.0 ? 0.0 : 3.14159);
          o.x += pec * flex * side * uPecAmp * sin(ph);
          o.z += pec * flex * uPecAmp * 0.7 * cos(ph);
          float pel = step(2.5, reg) * fin;
          o.x += pel * flex * 0.06 * sin(k * n - uPhase - 1.6 - flex * 2.0);
          o.z += pel * flex * 0.02 * sin(uTime * 2.4 + p.x * 5.0);
          return o;
        }
        void spine(float n, out float d, out float s) {
          float k = 6.2831853 * uWaveK;
          float env = 0.04 + 0.25 * n + 0.71 * n * n;
          float denv = 0.25 + 1.42 * n;
          float w = sin(k * n - uPhase), cw = cos(k * n - uPhase);
          d = uAmp * env * w + uTurn * n * n;
          float dd = uAmp * (denv * w + env * k * cw) + uTurn * 2.0 * n;
          s = -dd / uLen;
        }`
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
        float _n;
        vec3 _p = position + finOffset(position, _n);
        float _d, _s;
        spine(_n, _d, _s);
        float _c = inversesqrt(1.0 + _s * _s), _sn = _s * _c;
        objectNormal = vec3(objectNormal.x * _c + objectNormal.z * _sn, objectNormal.y, -objectNormal.x * _sn + objectNormal.z * _c);`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        transformed = vec3(_d + _p.x * _c, _p.y, _p.z - _p.x * _sn);`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vFinMask = aFin.r;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        ${CAUSTIC_PARS_GLSL}
        uniform float uCaus, uPocket, uFx, uFrozen, uClipOn;
        uniform vec3 uKeyDir, uRimCol, uCausCol, uClipP, uClipN;
        varying vec3 vWPos;
        varying float vFinMask;`
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
        if (uClipOn > 0.5 && dot(vWPos - uClipP, uClipN) > 0.0) discard;`
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
        if (uFx > 0.5) {
          vec3 nW = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
          vec3 vW = normalize(cameraPosition - vWPos);
          float fr = 1.0 - clamp(dot(nW, vW), 0.0, 1.0);
          if (uPocket > 0.001) {
            gl_FragColor.rgb += diffuseColor.rgb * vec3(0.8, 0.9, 1.0) * uPocket * 0.75 * (0.35 + 0.65 * max(0.0, nW.y));
            gl_FragColor.rgb += uRimCol * fr * fr * uPocket * 0.35;
          }
          if (uCaus > 0.001) {
            float up = smoothstep(-0.1, 0.8, nW.y);
            float ca = causticSample(vWPos.xz) * up * uCaus * (1.0 + 1.6 * uPocket);
            gl_FragColor.rgb += diffuseColor.rgb * uCausCol * ca * 0.9;
          }
          float back = max(0.0, -dot(nW, uKeyDir));
          float through = pow(max(0.0, dot(-vW, uKeyDir)), 2.0);
          gl_FragColor.rgb += diffuseColor.rgb * vFinMask * (back * 0.55 + through * 0.9) * (1.0 + uPocket) * vec3(1.0, 0.86, 0.7);
          gl_FragColor.rgb += uRimCol * fr * fr * fr * 0.28;
        }
        if (uFrozen > 0.001) {
          gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(dot(gl_FragColor.rgb, vec3(0.3, 0.59, 0.11))) * vec3(0.62, 0.8, 1.0) * 0.75, uFrozen);
        }`
      );
  };
  mat.customProgramCacheKey = () => 'samanaFish';
  mat.needsUpdate = true;
}

function patchIceBirthMaterial(mat, birthUniforms) {
  if (!mat) return;
  const prevCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(mat, shader, r);
    Object.assign(shader.uniforms, birthUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vIceL;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvIceL = position;`);

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vIceL;
        uniform vec3 uBreachPos, uHeartPos;
        uniform float uBreachT, uHeart, uIceK, uRingOn, uRingK;`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float bD = 0.0, bCore = 0.0, bRing = 0.0;
        if (uBreachT < 6.0) {
          bD = distance(vIceL, uBreachPos) / uIceK;
          bCore = exp(-bD * bD / (0.35 * uRingK)) * exp(-uBreachT * 0.7 / uRingK) * uRingK;
          float bq = (bD - uBreachT * 2.4 * uRingK) / (0.22 * uRingK);
          bRing = exp(-bq * bq) * exp(-uBreachT * 1.4 / uRingK) * uRingOn * uRingK;
          roughnessFactor = mix(roughnessFactor, 0.6, clamp(bCore * 1.3, 0.0, 1.0));
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        if (uBreachT < 6.0) normal = normalize(normal + (bRing * 0.55 + bCore * 0.4) * vec3(sin(bD * 38.0), cos(bD * 31.0), 0.0));`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (uBreachT < 6.0) totalEmissiveRadiance += vec3(0.72, 0.88, 1.0) * (bRing * 0.7 + bCore * 0.5);
        if (uHeart > 0.0) {
          vec3 hd = (vIceL - uHeartPos) / uIceK;
          totalEmissiveRadiance += vec3(1.0, 0.58, 0.26) * uHeart * exp(-dot(hd, hd) / 1.8) * 0.8;
        }`
      );
  };
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => (prevKey ? prevKey() : '') + '|iceBirth';
  mat.needsUpdate = true;
}

function createBubblePool(scene, count) {
  const alive = new Uint8Array(count);
  const p = new Float32Array(count * 3);
  const v = new Float32Array(count * 3);
  const age = new Float32Array(count);
  const life = new Float32Array(count);
  const size = new Float32Array(count);
  const seed = new Float32Array(count);

  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);

  const iPos = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
  const iDat = new THREE.InstancedBufferAttribute(new Float32Array(count * 2), 2).setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('iPos', iPos);
  geo.setAttribute('iDat', iDat);
  geo.instanceCount = 0;

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
    uniforms: {
      uFadeNear: { value: 35 },
      uFadeFar: { value: 130 },
      uFogDensity: { value: 0 },
    },
    vertexShader: /* glsl */ `
      attribute vec3 iPos;
      attribute vec2 iDat;
      uniform float uFadeNear, uFadeFar, uFogDensity;
      varying vec2 vUv;
      varying float vA;
      void main() {
        vUv = uv;
        vec4 mv = viewMatrix * vec4(iPos, 1.0);
        mv.xy += position.xy * iDat.x;
        float d = -mv.z;
        float fogF = exp(-uFogDensity * uFogDensity * d * d);
        vA = iDat.y * smoothstep(uFadeFar, uFadeNear, d) * fogF;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      varying float vA;
      void main() {
        vec2 q = vUv - 0.5;
        float d = length(q) * 2.0;
        if (d > 1.0) discard;
        float rim = smoothstep(0.72, 0.93, d) * (1.0 - smoothstep(0.93, 1.0, d));
        float spec = smoothstep(0.22, 0.0, length(q - vec2(-0.17, 0.19)));
        float fill = 0.06 * (1.0 - d);
        gl_FragColor = vec4(vec3(0.86, 0.95, 1.0), (rim * 0.75 + spec * 0.9 + fill) * vA);
      }
    `,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  mesh.visible = false;
  scene.add(mesh);

  let unit = 1;

  return {
    set unit(val) {
      unit = val;
    },
    setFade(near, far) {
      mat.uniforms.uFadeNear.value = near;
      mat.uniforms.uFadeFar.value = far;
    },
    spawn(px, py, pz, vx, vy, vz, sz, lf) {
      for (let i = 0; i < count; i++) {
        if (alive[i]) continue;
        alive[i] = 1;
        age[i] = 0;
        life[i] = lf;
        size[i] = sz;
        seed[i] = Math.random() * 100;
        const o = i * 3;
        p[o] = px;
        p[o + 1] = py;
        p[o + 2] = pz;
        v[o] = vx;
        v[o + 1] = vy;
        v[o + 2] = vz;
        return;
      }
    },
    update(dt, clock, fogDensity) {
      const drag = Math.exp(-1.6 * dt);
      let activeCount = 0;
      for (let i = 0; i < count; i++) {
        if (!alive[i]) continue;
        age[i] += dt;
        if (age[i] > life[i]) {
          alive[i] = 0;
          continue;
        }
        const o = i * 3;
        const sz = size[i];
        v[o + 1] += (0.9 * unit + sz * 10) * dt;
        v[o] *= drag;
        v[o + 1] *= drag;
        v[o + 2] *= drag;
        p[o] += v[o] * dt + Math.sin(clock * 7 + seed[i]) * 0.12 * unit * dt;
        p[o + 1] += v[o + 1] * dt;
        p[o + 2] += v[o + 2] * dt + Math.cos(clock * 6 + seed[i]) * 0.12 * unit * dt;

        const u = age[i] / life[i];
        iPos.array[activeCount * 3] = p[o];
        iPos.array[activeCount * 3 + 1] = p[o + 1];
        iPos.array[activeCount * 3 + 2] = p[o + 2];
        iDat.array[activeCount * 2] = sz * (1 + u * 0.4);
        iDat.array[activeCount * 2 + 1] = Math.min(1, age[i] / 0.08) * (1 - clamp01((u - 0.65) / 0.35));
        activeCount++;
      }
      geo.instanceCount = activeCount;
      mesh.visible = activeCount > 0;
      if (activeCount > 0) {
        iPos.needsUpdate = true;
        iDat.needsUpdate = true;
        mat.uniforms.uFogDensity.value = fogDensity;
      }
    },
    dispose() {
      scene.remove(mesh);
      geo.dispose();
      mat.dispose();
    },
  };
}

function hermite(out, tanOut, p0, m0, p1, m1, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  out
    .copy(p0)
    .multiplyScalar(2 * t3 - 3 * t2 + 1)
    .addScaledVector(m0, t3 - 2 * t2 + t)
    .addScaledVector(p1, -2 * t3 + 3 * t2)
    .addScaledVector(m1, t3 - t2);
  if (tanOut) {
    tanOut
      .copy(p0)
      .multiplyScalar(6 * t2 - 6 * t)
      .addScaledVector(m0, 3 * t2 - 4 * t + 1)
      .addScaledVector(p1, -6 * t2 + 6 * t)
      .addScaledVector(m1, 3 * t2 - 2 * t);
  }
  return out;
}

class CrystalBirthController {
  constructor(fish, block) {
    this.fish = fish;
    this.block = block;
    this.scene = fish.scene;
    this.reduced = fish.reduced;
    this.phase = 'unborn';
    this.t = 0;
    this.startAt = 0;
    this.births = 0;
    this.scale0 = 0.72;
    this.scaleNow = 0.72;
    this.k = 1;
    this.placed = false;
    this.precomputed = false;
    this.breached = false;
    this.insideL = new THREE.Vector3(0.4, -0.1, 0.25);
    this.sideL = new THREE.Vector3(1, 0, 0.4).normalize();
    this.cracks = [];
    this.ci = 0;
    this.exitL = new THREE.Vector3();
    this.nL = new THREE.Vector3();
    this.DL = new THREE.Vector3();
    this.exitW = new THREE.Vector3();
    this.nW = new THREE.Vector3();
    this.dir = new THREE.Vector3();
    this._lk = 0;
    this._hk = 0;
    this._inv = new THREE.Matrix4();
    this._qW = new THREE.Quaternion();
    this._q1 = new THREE.Quaternion();
    this._v = new THREE.Vector3();
    this._w = new THREE.Vector3();
    this._f = new THREE.Vector3();
    this._p0 = new THREE.Vector3();
    this._pose = {
      pL: new THREE.Vector3(),
      qL: new THREE.Quaternion(),
      frozen: 1,
      light: 0,
      heart: 0,
      hz: 0.12,
      amp: 0.02,
    };

    this.U = {
      uBreachPos: { value: new THREE.Vector3(0, -999, 0) },
      uBreachT: { value: 99 },
      uHeartPos: { value: new THREE.Vector3() },
      uHeart: { value: 0 },
      uIceK: { value: 1 },
      uRingOn: { value: this.reduced ? 0 : 1 },
      uRingK: { value: 1 },
    };

    this.light = new THREE.PointLight(0xffb450, 0, 7, 2);
    this.scene.add(this.light);

    if (block?.iceMaterial) patchIceBirthMaterial(block.iceMaterial, this.U);
    this._initFrostParticles();
  }

  _initFrostParticles() {
    this.frostN = this.reduced ? 0 : 120;
    this.frost = [];
    if (!this.frostN) return;
    const geo = new THREE.BufferGeometry();
    this.frPos = new Float32Array(this.frostN * 3);
    this.frA = new Float32Array(this.frostN);
    this.frS = new Float32Array(this.frostN);
    this.frSize = new Float32Array(this.frostN);
    geo.setAttribute('position', new THREE.BufferAttribute(this.frPos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aA', new THREE.BufferAttribute(this.frA, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aS', new THREE.BufferAttribute(this.frS, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);

    this.frMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
      uniforms: { uPR: { value: 1 }, uK: { value: 1 } },
      vertexShader: /* glsl */ `
        attribute float aA, aS;
        uniform float uPR, uK;
        varying float vA;
        void main() {
          vA = aA;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aS * uPR * 36.0 * uK / (-mv.z), 1.0, 7.0 * uPR);
        }
      `,
      fragmentShader: /* glsl */ `
        varying float vA;
        void main() {
          float r = length(gl_PointCoord - 0.5) * 2.0;
          float a = (smoothstep(1.0, 0.0, r) * 0.5 + smoothstep(0.3, 0.0, r) * 0.9) * vA;
          gl_FragColor = vec4(vec3(0.86, 0.95, 1.0), a);
        }
      `,
    });
    this.frPts = new THREE.Points(geo, this.frMat);
    this.frPts.frustumCulled = false;
    this.frPts.visible = false;
    this.scene.add(this.frPts);

    for (let i = 0; i < this.frostN; i++) {
      this.frost.push({ alive: false, p: new THREE.Vector3(), v: new THREE.Vector3(), age: 0, life: 1 });
    }
    this._frostLive = false;
  }

  _frostBurst(originW, normalW, intensity = 1, speedScale = 1) {
    if (!this.frostN) return;
    const n = this.k * speedScale;
    const count = Math.max(1, Math.round(this.frostN * intensity));
    const t1 = new THREE.Vector3(0, 1, 0).cross(normalW);
    if (t1.lengthSq() < 0.01) t1.set(1, 0, 0);
    t1.normalize();
    const t2 = new THREE.Vector3().copy(normalW).cross(t1);
    for (let i = 0; i < count; i++) {
      const f = this.frost[i];
      f.alive = true;
      f.age = 0;
      f.life = 0.9 + Math.random() * 1.6;
      this.frSize[i] = 0.4 + Math.random() * 1.3;
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * 0.35 * this.k;
      f.p.copy(originW).addScaledVector(t1, Math.cos(a) * r).addScaledVector(t2, Math.sin(a) * r);
      const vn = (0.5 + Math.random() * 2.4) * n;
      const vt = Math.random() * 1.5 * n;
      f.v.copy(normalW).multiplyScalar(vn).addScaledVector(t1, Math.cos(a) * vt).addScaledVector(t2, Math.sin(a) * vt);
    }
    this._frostLive = true;
  }

  tickFrost(dt) {
    if (this.U.uBreachT.value < 50) this.U.uBreachT.value += dt;
    if (!this._frostLive || !this.frostN) return;
    const drag = Math.exp(-2.4 * dt);
    const lift = 0.12 * this.k * dt;
    let count = 0;
    for (let i = 0; i < this.frostN; i++) {
      const f = this.frost[i];
      if (!f.alive) continue;
      f.age += dt;
      if (f.age > f.life) {
        f.alive = false;
        continue;
      }
      f.v.multiplyScalar(drag);
      f.v.y += lift;
      f.p.addScaledVector(f.v, dt);
      const u = f.age / f.life;
      this.frPos[count * 3] = f.p.x;
      this.frPos[count * 3 + 1] = f.p.y;
      this.frPos[count * 3 + 2] = f.p.z;
      this.frA[count] = Math.min(1, f.age / 0.05) * Math.pow(1 - u, 1.5);
      this.frS[count] = this.frSize[i];
      count++;
    }
    const geo = this.frPts.geometry;
    geo.setDrawRange(0, count);
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aA.needsUpdate = true;
    geo.attributes.aS.needsUpdate = true;
    this.frPts.visible = count > 0;
    this.frMat.uniforms.uPR.value = this.fish.sizes.pointRatio ?? this.fish.sizes.pixelRatio;
    this.frMat.uniforms.uK.value = this.k;
    if (!count) this._frostLive = false;
  }

  precompute() {
    if (this.precomputed || !this.block?._iceFromGLB || !this.block?.iceMesh) return;
    const cs = this.block.crystalSize;
    this.k = (cs.x + cs.y + cs.z) / 3 / 5.36;
    this.U.uIceK.value = this.k;
    this.light.distance = 7 * this.k;

    // Sample surface cracks along Fibonacci directions
    const geo = this.block.iceMesh.geometry;
    const posAttr = geo.attributes.position;
    const idxAttr = geo.index?.array || null;
    const triCount = idxAttr ? idxAttr.length / 3 : posAttr.count / 3;
    const lray = new THREE.Ray();
    const ta = new THREE.Vector3();
    const tb = new THREE.Vector3();
    const tc = new THREE.Vector3();
    const th = new THREE.Vector3();
    const te = new THREE.Vector3();

    const crackCount = 24;
    for (let r = 0; r < crackCount; r++) {
      const a = 1 - (2 * (r + 0.5)) / crackCount;
      const rad = Math.sqrt(Math.max(0, 1 - a * a));
      const phi = r * 2.399963229728653;
      const dir = new THREE.Vector3(Math.cos(phi) * rad, a, Math.sin(phi) * rad);
      lray.origin.copy(dir).multiplyScalar(12);
      lray.direction.copy(dir).negate();

      let bestDistSq = Infinity;
      const hitPos = new THREE.Vector3();
      const hitNorm = new THREE.Vector3();
      for (let f = 0; f < triCount; f++) {
        const i0 = idxAttr ? idxAttr[f * 3] : f * 3;
        const i1 = idxAttr ? idxAttr[f * 3 + 1] : f * 3 + 1;
        const i2 = idxAttr ? idxAttr[f * 3 + 2] : f * 3 + 2;
        ta.fromBufferAttribute(posAttr, i0);
        tb.fromBufferAttribute(posAttr, i1);
        tc.fromBufferAttribute(posAttr, i2);
        if (!lray.intersectTriangle(ta, tb, tc, false, th)) continue;
        const dSq = th.distanceToSquared(lray.origin);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          hitPos.copy(th);
          hitNorm.subVectors(tc, tb).cross(te.subVectors(ta, tb)).normalize();
          if (hitNorm.dot(dir) < 0) hitNorm.negate();
        }
      }
      if (bestDistSq < Infinity) {
        const D = new THREE.Vector3().copy(dir).add(hitNorm).normalize();
        if (Math.abs(D.y) < 0.65) {
          this.cracks.push({ dir, e: hitPos, n: hitNorm, D });
        }
      }
    }

    if (!this.cracks.length) {
      this.cracks.push({
        dir: new THREE.Vector3(0.6, 0.1, 0.8).normalize(),
        e: new THREE.Vector3(1.1, 0.1, 1.3),
        n: new THREE.Vector3(0.6, 0.1, 0.8).normalize(),
        D: new THREE.Vector3(0.6, 0.1, 0.8).normalize(),
      });
    }

    // Place resting fish inside clear quadrant near front-right of crystal
    this.insideL.set(0.35 * cs.x * 0.35, -0.05 * cs.y, 0.35 * cs.z * 0.35);
    this.sideL.set(0.7, 0.05, 0.7).normalize();
    this.placed = true;
    this.phase = 'inside';
    this.precomputed = true;
  }

  pickCrack(cam) {
    if (!this.cracks.length) return;
    this.block.group.updateMatrixWorld(true);
    const mw = this.block.group.matrixWorld;
    let bestScore = -Infinity;
    let bestIdx = 0;
    const dW = new THREE.Vector3();
    const toCam = new THREE.Vector3();
    const blockCenter = new THREE.Vector3().setFromMatrixPosition(mw);
    toCam.copy(cam.position).sub(blockCenter).normalize();

    for (let i = 0; i < this.cracks.length; i++) {
      const c = this.cracks[i];
      dW.copy(c.D).transformDirection(mw);
      const score = dW.dot(toCam) - Math.abs(dW.y) * 0.5 + dW.x * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    this.ci = bestIdx;
    const chosen = this.cracks[bestIdx];
    this.exitL.copy(chosen.e);
    this.nL.copy(chosen.n);
    this.DL = chosen.D;
  }

  startBirth(cam, fast = false) {
    if (this.phase !== 'inside') return;
    this.pickCrack(cam);
    this.breached = false;
    this.t = 0;
    this.wakeT = this.reduced ? 0.8 : fast ? 0.6 : 1.5;
    this.exitT = this.reduced ? 1.6 : 1.05;
    this._capture();
    this.phase = fast ? 'wake' : 'frozen';
    this.startAt = this.fish.clock + 1.1;
  }

  hurry() {
    if (this.phase === 'inside' || this.phase === 'frozen' || this.phase === 'wake') {
      if (this.phase === 'inside') this.pickCrack(this.fish._cam);
      this._beginExit(0.4);
    }
  }

  toInside() {
    if (!this.placed) return;
    this.phase = 'inside';
    this.t = 0;
    this._lk = this._hk = 0;
    this.light.intensity = 0;
    this.U.uHeart.value = 0;
    this.scaleNow = this.scale0;
    this.fish.uniforms.uFrozen.value = 1;
  }

  skip() {
    if (this.phase === 'done') return;
    this.phase = 'done';
    this.births++;
    this._lk = this._hk = 0;
    this.light.intensity = 0;
    this.U.uHeart.value = 0;
    this.fish.uniforms.uFrozen.value = 0;
  }

  get active() {
    return (
      this.phase === 'inside' ||
      this.phase === 'frozen' ||
      this.phase === 'wake' ||
      this.phase === 'exit'
    );
  }

  _capture() {
    const f = this.fish;
    const b = this.block;
    b.group.updateMatrixWorld(true);
    const p = new THREE.Vector3().copy(this.insideL).applyMatrix4(b.group.matrixWorld);
    const v = new THREE.Vector3().copy(this.sideL).transformDirection(b.group.matrixWorld);
    f._m.lookAt(v, f._zero, WORLD_UP);
    const q = new THREE.Quaternion().setFromRotationMatrix(f._m);
    this._inv.copy(b.group.matrixWorld).invert();
    this._pose.pL.copy(p).applyMatrix4(this._inv);
    b.group.getWorldQuaternion(this._qW);
    this._pose.qL.copy(this._qW).invert().multiply(q);
    this._pose.frozen = 1;
    this._pose.light = this._lk;
    this._pose.heart = this._hk;
    this._pose.hz = 0.12;
    this._pose.amp = 0.02;
  }

  _beginExit(dur) {
    const b = this.block;
    b.group.updateMatrixWorld(true);
    const mw = b.group.matrixWorld;
    const s = mw.getMaxScaleOnAxis() || 1;
    const c = this.cracks[this.ci] || this.cracks[0];
    this.exitL.copy(c.e);
    this.nL.copy(c.n);
    this.DL = c.D;
    const bl = this.fish._homeBL || this.fish.bl;
    const dist = 1.05 * bl;
    const r = this.insideL.distanceTo(c.e) * 1.2;
    const m0 = this.sideL.clone().multiplyScalar(r);
    const m1 = c.D.clone().multiplyScalar(r);
    const outP = c.e.clone().addScaledVector(c.D, dist / s);

    const pieces = [{ h: [this.insideL.clone(), m0, c.e.clone(), m1] }, { l: [c.e.clone(), outP] }];
    this._path = this._mkPath(pieces);
    this._sMouth = this._path.s[16];
    this.phase = 'exit';
    this.t = 0;
    this.exitT = dur;
    this.vEnd = (this.reduced ? 0.4 : 0.53) * (bl / s);
  }

  _mkPath(pieces) {
    const sub = 16;
    const n = pieces.length * sub + 1;
    const s = new Float32Array(n);
    const k = new Float32Array(n);
    const pa = new THREE.Vector3();
    const pb = new THREE.Vector3();
    let acc = 0;
    let idx = 0;
    for (let i = 0; i < pieces.length; i++) {
      for (let j = i === 0 ? 0 : 1; j <= sub; j++) {
        this._pieceAt(pieces[i], j / sub, pb, null);
        if (idx > 0) acc += pb.distanceTo(pa);
        s[idx] = acc;
        k[idx] = i + j / sub;
        pa.copy(pb);
        idx++;
      }
    }
    return { pieces, s, k, n: idx, L: acc };
  }

  _pieceAt(piece, u, out, tanOut) {
    if (piece.h) return hermite(out, tanOut, piece.h[0], piece.h[1], piece.h[2], piece.h[3], u);
    out.copy(piece.l[0]).lerp(piece.l[1], u);
    if (tanOut) tanOut.subVectors(piece.l[1], piece.l[0]);
    return out;
  }

  _pathAt(path, dist, out, tanOut) {
    const s = path.s;
    let lo = 0;
    let hi = path.n - 1;
    const d = Math.max(0, Math.min(path.L, dist));
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (s[mid] <= d) lo = mid;
      else hi = mid;
    }
    const frac = s[hi] > s[lo] ? (d - s[lo]) / (s[hi] - s[lo]) : 0;
    const c = path.k[lo] + (path.k[hi] - path.k[lo]) * frac;
    const pIdx = Math.max(0, Math.min(path.pieces.length - 1, Math.floor(c - 1e-6)));
    this._pieceAt(path.pieces[pIdx], clamp01(c - pIdx), out, tanOut);
    if (tanOut && tanOut.lengthSq() > 1e-12) tanOut.normalize();
    return out;
  }

  step(dt, clock) {
    const f = this.fish;
    const S = f.S;
    const u = f.uniforms;
    const b = this.block;
    b.group.updateMatrixWorld(true);
    const mw = b.group.matrixWorld;
    const scaleAxis = mw.getMaxScaleOnAxis() || 1;
    b.group.getWorldQuaternion(this._qW);

    if (this.phase === 'frozen') {
      if (clock >= this.startAt) {
        this.phase = 'wake';
        this.t = 0;
      }
    } else {
      this.t += dt;
    }

    const pos = S.pos;
    const fwd = this._f;
    let hz = 0.12;
    let amp = 0.02;
    let frozen = 0;
    let heart = 0;
    let light = 0;
    let finished = false;
    let qOverride = null;
    let clip = 0;

    const sideW = this._v.copy(this.sideL).transformDirection(mw);

    if (this.phase === 'inside' || this.phase === 'frozen') {
      pos.copy(this.insideL).applyMatrix4(mw);
      fwd.copy(sideW);
      frozen = 1;
      this.scaleNow = this.scale0;
      S.vel.set(0, 0, 0);
    } else if (this.phase === 'wake') {
      const r = Math.min(1, this.t / this.wakeT);
      const ease = r * r * (3 - 2 * r);
      const pulse = this.reduced ? 1 : 0.88 + 0.12 * Math.sin(clock * 7);
      light = Math.max(r * r * pulse, this._pose.light * (1 - ease));
      heart = Math.max(r * r * (this.reduced ? 1 : 0.85 + 0.15 * Math.sin(clock * 5)), this._pose.heart * (1 - ease));
      frozen = this._pose.frozen * (1 - ease);
      pos.copy(this._pose.pL).applyMatrix4(mw);
      qOverride = this._q1.copy(this._qW).multiply(this._pose.qL);
      fwd.set(0, 0, 1).applyQuaternion(qOverride);
      hz = this._pose.hz + ((this.reduced ? 0.2 + 0.5 * r : 0.2 + 0.9 * r) - this._pose.hz) * Math.min(1, r * 3);
      amp = 0.025 + 0.03 * r;
      S.vel.set(0, 0, 0);
      if (this.t >= this.wakeT) {
        this._beginExit(this.exitT);
        qOverride = null;
      }
    } else if (this.phase === 'exit') {
      const v0 = 0;
      const dur = Math.max(0.001, this.exitT);
      const s = clamp01(this.t / dur);
      const L = this._path.L;
      const dist = L * (-2 * s * s * s + 3 * s * s) + this.vEnd * dur * (s * s * s - s * s);
      const vel = (L * (-6 * s * s + 6 * s) + this.vEnd * dur * (3 * s * s - 2 * s)) / dur;
      this._pathAt(this._path, dist, this._p0, this._w);
      pos.copy(this._p0).applyMatrix4(mw);
      fwd.copy(this._w).transformDirection(mw);
      S.vel.copy(fwd).multiplyScalar(vel * scaleAxis);

      const W = dist / Math.max(1e-6, L);
      this.scaleNow = this.scale0 + (1 - this.scale0) * smoothstep(W * 1.5, 0, 1);
      if (dist < this._sMouth + (0.6 * (f._homeBL || f.bl)) / scaleAxis) clip = 1;

      hz = this.reduced ? 1 : 1.4 + 1.6 * Math.sin(Math.PI * s);
      amp = this.reduced ? 0.06 : 0.09;
      light = Math.pow(Math.max(0, 1 - 1.3 * W), 2);
      heart = Math.pow(Math.max(0, 1 - 1.3 * W), 2);

      this._w.copy(fwd).multiplyScalar(HEAD_Z * f.pivot.scale.x).add(pos);
      if (
        !this.breached &&
        this._w
          .sub(this.exitW.copy(this.exitL).applyMatrix4(mw))
          .dot(this.nW.copy(this.nL).transformDirection(mw)) > 0
      ) {
        this.breached = true;
        this.U.uBreachPos.value.copy(this.exitL);
        this.U.uBreachT.value = 0;
        this.U.uRingK.value = 1;
        if (!this.reduced) {
          this._frostBurst(this.exitW, this.nW);
          f._burstBubbles();
        }
      }

      if (s >= 1) {
        this.births++;
        this.scaleNow = 1;
        this.phase = 'done';
        finished = true;
      }
    }

    this._lk = light > this._lk ? Math.min(light, this._lk + dt * 4) : Math.max(light, this._lk - dt * 6);
    this._hk = heart > this._hk ? Math.min(heart, this._hk + dt * 4) : Math.max(heart, this._hk - dt * 6);
    this.light.position.copy(pos);
    this.light.intensity = 3.2 * this._lk * this.k * this.k;
    this._inv.copy(mw).invert();
    this.U.uHeartPos.value.copy(pos).applyMatrix4(this._inv);
    this.U.uHeart.value = this._hk;
    u.uFrozen.value = frozen;
    S.fwd.copy(fwd);
    f._hz = hz;
    f._phaseAcc = (f._phaseAcc + 6.2831853 * hz * dt) % 628.31853;
    u.uPhase.value = f._phaseAcc;
    u.uAmp.value += (amp - u.uAmp.value) * Math.min(1, dt * 6);
    u.uTurn.value *= 0.9;
    f._finPhase = (f._finPhase + 6.2831853 * 1.2 * dt) % 628.31853;
    u.uFinPhase.value = f._finPhase;
    u.uPecAmp.value = 0.08;
    u.uFinAmp.value = 0.07;
    u.uTime.value = clock;

    if (qOverride) {
      f.group.quaternion.copy(qOverride);
    } else {
      f._m.lookAt(fwd, f._zero, WORLD_UP);
      f.group.quaternion.setFromRotationMatrix(f._m);
    }
    f.group.position.copy(pos);

    if (clip) {
      u.uClipP.value.copy(this.exitL).applyMatrix4(mw);
      u.uClipN.value.copy(this.nL).transformDirection(mw);
    }
    u.uClipOn.value = clip;

    if (finished) {
      this.light.intensity = 0;
      this.U.uHeart.value = 0;
      this._lk = this._hk = 0;
      u.uFrozen.value = 0;
    }
    return finished;
  }

  dispose() {
    this.scene.remove(this.light);
    if (this.frPts) {
      this.scene.remove(this.frPts);
      this.frPts.geometry.dispose();
      this.frMat.dispose();
    }
  }
}

export function createGoldfish({ scene, sizes, caps, caustics, showcase, fishGltf }) {
  const reduced = caps.reducedMotion;
  const motion = reduced ? 0 : 1;

  const params = {
    visible: true,
    length: caps.isMobile ? 5.2 : 8,
    peekHold: [4, 5.5],
    hideHold: [5, 8],
    firstPeek: 1.2,
    lapRetarget: 7,
    lapArrive: 0.8,
    footerFish: {
      x: caps.isMobile ? 0.8 : 0,
      y: caps.isMobile ? -120.5 : -118,
      z: -136,
    },
    heroScale: caps.isMobile ? 1.05 : 1,
    chaseGain: 0.7,
    lagMax: 1.5,
    leash: 4,
    offsetMax: 3,
    ampMul: 1,
    freqMul: 1,
    waveK: 1,
    envIntensity: 0.6,
  };

  const group = new THREE.Group();
  const pivot = new THREE.Group();
  group.add(pivot);
  group.matrixAutoUpdate = false;
  pivot.matrixAutoUpdate = false;
  group.visible = false;
  scene.add(group);

  const uniforms = createFishUniforms();
  const causticU = caustics?.uniforms || { uCaustic: { value: null }, uCausticTime: { value: 0 } };
  const material = new THREE.MeshStandardMaterial({
    map: getDummyTexture('srgb'),
    roughnessMap: getDummyTexture('data'),
    normalMap: getDummyTexture('normal'),
    side: THREE.DoubleSide,
  });
  patchFishMaterial(material, uniforms, causticU, params.envIntensity);

  let model = null;
  let builtOk = false;
  const placeholderMesh = new THREE.Mesh(createPlaceholderGeometry({ extra: { aFin: 4 } }), material);
  placeholderMesh.frustumCulled = false;
  pivot.add(placeholderMesh);

  const bubbles = reduced ? null : createBubblePool(scene, caps.isMobile || caps.tier === 'low' ? 72 : 96);

  // Bake GLB into vertex-wave ready mesh
  if (fishGltf?.scene) {
    model = fishGltf.scene;
    const normMat = new THREE.Matrix3();
    model.traverse((child) => {
      if (!child.isMesh) return;
      const geo = child.geometry;
      if (geo.getAttribute('color')) {
        geo.setAttribute('aFin', geo.getAttribute('color'));
        geo.deleteAttribute('color');
      }
      child.updateMatrix();
      const posAttr = geo.getAttribute('position');
      if (posAttr) {
        const outPos = new Float32Array(posAttr.count * 3);
        const pv = new THREE.Vector3();
        for (let i = 0; i < posAttr.count; i++) {
          pv.fromBufferAttribute(posAttr, i).applyMatrix4(child.matrix);
          outPos[i * 3] = pv.x;
          outPos[i * 3 + 1] = pv.y;
          outPos[i * 3 + 2] = pv.z;
        }
        geo.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
      }
      normMat.getNormalMatrix(child.matrix);
      const norm = geo.getAttribute('normal');
      if (norm) {
        const outNorm = new Float32Array(norm.count * 3);
        const nv = new THREE.Vector3();
        for (let i = 0; i < norm.count; i++) {
          nv.fromBufferAttribute(norm, i).applyMatrix3(normMat).normalize();
          outNorm[i * 3] = nv.x;
          outNorm[i * 3 + 1] = nv.y;
          outNorm[i * 3 + 2] = nv.z;
        }
        geo.setAttribute('normal', new THREE.Float32BufferAttribute(outNorm, 3));
      }
      child.position.set(0, 0, 0);
      child.quaternion.identity();
      child.scale.set(1, 1, 1);
      child.updateMatrix();
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      child.frustumCulled = false;
      child.layers.enable(LAYERS.OCCLUDER);
      child.layers.enable(LAYERS.SNAPSHOT);

      copyMaterialMaps(material, child.material);
      material.metalness = 0;
      material.roughness = 0.62;
      child.material = material;
    });
    pivot.remove(placeholderMesh);
    placeholderMesh.geometry.dispose();
    pivot.add(model);
    builtOk = true;
  }

  const block3 = showcase?.blocks?.slice().sort((a, b) => (a.config.t ?? 0) - (b.config.t ?? 0)).at(-1) || null;

  const S = {
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    fwd: new THREE.Vector3(1, 0, 0),
    speed: 0,
    sT: 0,
    aCur: 0,
    omega: 0,
    wY: 0,
    wP: 0,
    escape: new THREE.Vector3(1, 0, 0),
    escS: new THREE.Vector3(1, 0, 0),
    mood: 'calm',
    startleT: -10,
    startFast: false,
    stillT: 0,
    yawRate: 0,
    bank: 0,
    cSign: 1,
    seeded: false,
  };

  const ptr = {
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    active: false,
    down: false,
    touch: false,
    teleportT: -10,
    fresh: false,
    releaseAt: -1,
    lastT: 0,
  };

  let clock = 0;
  let phaseAcc = 0;
  let finPhase = 0;
  let hzNow = 0;
  let bl = params.length;
  let sizeBL = params.length;
  let sizePrev = params.length;
  let homeBL = params.length;
  let homeRest = 10;
  let diveSize = params.length;
  let blEase = false;
  let leg = 'off';
  let phase = 0;
  let gProg = 0;
  let trip = false;
  let tripDir = -1;
  let cruiseTo = false;
  let poolTrip = false;
  let poolDiving = false;
  let poolDown = true;
  let hovering = false;
  let hoverT = 0;
  let hoverEnd = -10;
  let trimV = 0;
  let tgtJump = false;
  let wlSide = 0;
  let tailBub = 0;
  let bubTrail = 0;
  let nextIdleBubble = 4;
  let lapI = 0;
  let lapNext = 0;
  let bobK = 1;
  let pitchLim = PITCH_LIMIT;
  let byK = 1.05;
  let byBL = 0;
  let lrPx = 0;
  let lrX = 0;
  let lrY = 0;

  const homeState = { armed: false, peek: false, side: 1, until: 0, arrived: false, settled: -1, first: true };
  const hx = { phi: 0, prev: 0, dirT: 1, down: 1 };
  const pxState = { phi: 0, prev: 0, dirT: 1, down: 1, s0: 1, through: 0 };

  const target = new THREE.Vector3();
  const footerPos = new THREE.Vector3(params.footerFish.x, params.footerFish.y, params.footerFish.z);
  const fromPt = new THREE.Vector3();
  const endPt = new THREE.Vector3();
  const lapPt = new THREE.Vector3();
  const lapLab = new THREE.Vector3();
  const hoverSpot = new THREE.Vector3();
  const hoverFwd = new THREE.Vector3(1, 0, 0);
  const heroFwd = new THREE.Vector3(1, 0, 0);
  const heroSide = new THREE.Vector3();
  const heroQ = new THREE.Quaternion();
  const offset = new THREE.Vector3();
  const offTarget = new THREE.Vector3();
  const tStar = new THREE.Vector3();
  const lead = new THREE.Vector3();
  const leadV = new THREE.Vector3();
  const leadD = new THREE.Vector3();
  const leadVel = new THREE.Vector3();
  const poseL = new THREE.Vector3();
  const tl = new THREE.Vector3();
  const tlPrev = new THREE.Vector3();
  const tlVel = new THREE.Vector3();
  const camPrev = new THREE.Vector3();
  const camQPrev = new THREE.Quaternion();
  const dq = new THREE.Quaternion();
  const diveFrom = new THREE.Vector3();
  diveFrom.valid = false;
  const iceCenter = new THREE.Vector3();
  let iceRadius = 1;
  let iceInit = false;
  const iceBox = new THREE.Box3();
  const ndcBox = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  const corner = new THREE.Vector3();
  const diveInfo = {};
  const _b3Pos = new THREE.Vector3();
  const _b3Look = new THREE.Vector3();
  let birthShown = false;

  // Scratch vectors
  const _v = new THREE.Vector3();
  const _w = new THREE.Vector3();
  const _e = new THREE.Vector3();
  const _D = new THREE.Vector3();
  const _Vd = new THREE.Vector3();
  const _esc = new THREE.Vector3(1, 0, 0);
  const _lat2 = new THREE.Vector3();
  const _right = new THREE.Vector3();
  const _upv = new THREE.Vector3();
  const _camFwd = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _m = new THREE.Matrix4();
  const _zero = new THREE.Vector3();
  const _zAxis = new THREE.Vector3(0, 0, 1);
  const _sc2 = new THREE.Vector3();
  const _inF = new THREE.Vector3();
  const _capA = new THREE.Vector3();
  const _capB = new THREE.Vector3();
  const _sa = { x: 0, y: 0, z: 0 };
  const _sb = { x: 0, y: 0, z: 0 };
  const _sp = { x: 0, y: 0, z: 0 };
  const _pf = { x: 0, y: 0, z: 0 };
  const _seg = { d: 0, x: 0, y: 0 };
  const _centerLocal = new THREE.Vector3(0, 0, (HEAD_Z + TAIL_Z) * 0.5);
  const _keyDir = new THREE.Vector3();
  const _shaftQ = new THREE.Vector3();
  const pWalls = { r: [0, 0], v: [0, 0], out: [false, false] };
  let activeCam = null;

  const birthCtx = {
    scene,
    sizes,
    reduced,
    uniforms,
    pivot,
    group,
    S,
    _zero,
    _m,
    _burstBubbles: burstBubbles,
    get clock() {
      return clock;
    },
    get _cam() {
      return activeCam;
    },
    get _homeBL() {
      return homeBL;
    },
    get bl() {
      return bl;
    },
    get _phaseAcc() {
      return phaseAcc;
    },
    set _phaseAcc(v) {
      phaseAcc = v;
    },
    get _finPhase() {
      return finPhase;
    },
    set _finPhase(v) {
      finPhase = v;
    },
    get _hz() {
      return hzNow;
    },
    set _hz(v) {
      hzNow = v;
    },
  };
  const birth = block3 ? new CrystalBirthController(birthCtx, block3) : null;

  function feedPointer(x, y, ts) {
    const dt = Math.max(1, ts - ptr.lastT) / 1000;
    ptr.lastT = ts;
    const dist = Math.hypot(x - ptr.x, y - ptr.y);
    if (!ptr.active || dist > 120) {
      ptr.teleportT = clock;
      ptr.fresh = true;
    }
    if (ptr.active) {
      ptr.vx += ((x - ptr.x) / dt - ptr.vx) * 0.5;
      ptr.vy += ((y - ptr.y) / dt - ptr.vy) * 0.5;
    }
    ptr.x = x;
    ptr.y = y;
    ptr.active = true;
  }

  const onPtrMove = (e) => {
    if (e.pointerType !== 'touch' || ptr.down) feedPointer(e.clientX, e.clientY, e.timeStamp || performance.now());
  };
  const onPtrDown = (e) => {
    ptr.down = true;
    ptr.touch = e.pointerType !== 'mouse';
    ptr.releaseAt = -1;
    feedPointer(e.clientX, e.clientY, e.timeStamp || performance.now());
    if (ptr.touch) tap(e.clientX, e.clientY);
  };
  const onPtrUp = (e) => {
    ptr.down = false;
    if (e.pointerType !== 'mouse') ptr.releaseAt = clock + 0.4;
  };
  const onPtrOut = (e) => {
    if (!e.relatedTarget && e.pointerType === 'mouse') ptr.active = false;
  };
  const onBlur = () => {
    ptr.active = false;
    ptr.down = false;
  };

  window.addEventListener('pointermove', onPtrMove, { passive: true });
  window.addEventListener('pointerdown', onPtrDown, { passive: true });
  window.addEventListener('pointerup', onPtrUp, { passive: true });
  window.addEventListener('pointercancel', onPtrUp, { passive: true });
  window.addEventListener('pointerout', onPtrOut, { passive: true });
  window.addEventListener('blur', onBlur);

  function spawnLocalBubble(lx, ly, lz, vx, vy, vz, sz, lf) {
    if (!bubbles) return;
    _w.set(lx, ly, lz).multiplyScalar(pivot.scale.x).applyQuaternion(group.quaternion).add(S.pos);
    bubbles.spawn(_w.x, _w.y, _w.z, vx, vy, vz, sz, lf);
  }

  function burstBubbles(n = 14) {
    if (!bubbles) return;
    const scale = bl / BASE_LEN;
    for (let i = 0; i < n; i++) {
      const side = i % 2 ? 1 : -1;
      const headDrop = i % 5 === 0;
      spawnLocalBubble(
        headDrop ? 0 : side * 0.24,
        headDrop ? -0.08 : -0.02 + Math.random() * 0.1,
        headDrop ? 0.66 : 0.38,
        S.vel.x * 0.15 + ((Math.random() - 0.5) * 0.9 + side * 0.25) * scale,
        (0.2 + Math.random() * 0.5) * scale,
        S.vel.z * 0.15 + (Math.random() - 0.5) * 0.9 * scale,
        (0.018 + Math.random() * 0.026) * bl,
        1.4 + Math.random()
      );
    }
  }
  if (birth) birth.fish._burstBubbles = burstBubbles;

  const ppwAt = (p) => sizes.height / (2 * Math.max(0.001, activeCam.position.distanceTo(p)) * Math.tan(THREE.MathUtils.degToRad(activeCam.fov / 2)));
  const fishCenterWorld = (out) => out.copy(_centerLocal).multiplyScalar(pivot.scale.x).applyQuaternion(group.quaternion).add(S.pos);
  const toScreen = (p, out) => {
    _v.copy(p).project(activeCam);
    out.x = (_v.x * 0.5 + 0.5) * sizes.width;
    out.y = (-_v.y * 0.5 + 0.5) * sizes.height;
    out.z = _v.z;
    return out;
  };
  const capsulePx = (pos) => {
    const sc = pivot.scale.x;
    _capA.set(0, 0, 0.2 * sc).applyQuaternion(group.quaternion).add(pos);
    toScreen(_capA, _sa);
    _capB.set(uniforms.uTurn.value * 0.56 * sc, 0, -0.8 * sc).applyQuaternion(group.quaternion).add(pos);
    toScreen(_capB, _sb);
    return 0.7 * sc * Math.max(ppwAt(_capA), ppwAt(_capB));
  };
  const segDist = (x, y) => {
    const dx = _sb.x - _sa.x;
    const dy = _sb.y - _sa.y;
    const h = clamp01(((x - _sa.x) * dx + (y - _sa.y) * dy) / (dx * dx + dy * dy + 1e-6));
    _seg.x = _sa.x + dx * h;
    _seg.y = _sa.y + dy * h;
    _seg.d = Math.hypot(x - _seg.x, y - _seg.y);
    return _seg;
  };

  function tap(x, y) {
    if (!builtOk || !group.visible || !activeCam) return;
    fishCenterWorld(_sc2);
    toScreen(_sc2, _sp);
    const dx = _sp.x - x;
    const dy = _sp.y - y;
    const d = Math.hypot(dx, dy) || 1;
    if (d - capsulePx(S.pos) < 220) startle(dx / d, dy / d);
  }

  function startle(nx, ny) {
    if (!builtOk || !S.seeded || !activeCam) return;
    S.startFast = S.speed > SWIM_PARAMS.cruise * bl * 2;
    S.startleT = clock;
    S.mood = 'flee';
    basis(activeCam);
    chooseEscape(nx, ny, S.escape, false);
    S.escS.copy(S.escape);
    S.cSign = Math.sign(S.fwd.x * S.escape.z - S.fwd.z * S.escape.x) || 1;
    burstBubbles();
  }

  function basis(cam) {
    _right.set(1, 0, 0).applyQuaternion(cam.quaternion);
    _upv.set(0, 1, 0).applyQuaternion(cam.quaternion);
    cam.getWorldDirection(_camFwd);
  }

  const roomAt = (p) => {
    _v.copy(p).project(activeCam);
    return Math.min((0.72 - Math.abs(_v.x)) / 0.72, (0.62 - Math.abs(_v.y)) / 0.62);
  };

  function chooseEscape(nx, ny, out, smooth) {
    fishCenterWorld(_sc2);
    toScreen(_sc2, _pf);
    const ppw = ppwAt(_sc2);
    const cap = capsulePx(S.pos);
    const spdPx = Math.min(Math.max(S.speed, SWIM_PARAMS.flee * bl) * ppw, 22 * 60) * 1.1;
    const lookDist = 2 * (bl / BASE_LEN);
    const comfort = 95 + 45 * Math.min(1, sizes.width / 900);
    let bestScore = -1e9;
    const px = nx;
    const py = -ny;

    for (const ang of ESCAPE_ANGLES) {
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      _e
        .copy(_right)
        .multiplyScalar(px * ca - py * sa)
        .addScaledVector(_upv, px * sa + py * ca)
        .addScaledVector(_camFwd, 0.1)
        .normalize();
      _w.copy(S.pos).addScaledVector(_e, lookDist);
      const sx = _e.dot(_right);
      const sy = -_e.dot(_upv);
      let minClear = 1e9;
      if (ptr.active) {
        for (let t = 0; t <= 0.6001; t += 0.1) {
          minClear = Math.min(
            minClear,
            Math.hypot(_pf.x + sx * spdPx * t - (ptr.x + ptr.vx * t), _pf.y + sy * spdPx * t - (ptr.y + ptr.vy * t)) - cap
          );
        }
      }
      const score =
        2.2 * Math.max(-1, Math.min(1, roomAt(_w))) +
        Math.cos(ang) +
        0.25 * _e.dot(S.fwd) +
        (smooth ? 0.35 * _e.dot(S.escS) : 0) +
        2.5 * Math.max(-1.5, Math.min(1, minClear / (comfort * 0.6)));
      if (score > bestScore) {
        bestScore = score;
        out.copy(_e);
      }
    }
    return out;
  }

  function updateIceBounds(dt) {
    const iceMesh = block3?.iceMesh;
    if (!iceMesh) return false;
    iceMesh.updateWorldMatrix(true, false);
    if (!iceMesh.geometry.boundingBox) iceMesh.geometry.computeBoundingBox();
    iceBox.copy(iceMesh.geometry.boundingBox).applyMatrix4(iceMesh.matrixWorld);
    iceBox.getCenter(_v);
    if (iceInit) iceCenter.lerp(_v, 1 - Math.exp(-dt * 0.5));
    else iceCenter.copy(_v);
    iceInit = true;
    iceBox.translate(_w.copy(iceCenter).sub(_v));
    iceRadius = iceBox.getSize(_v).length() * 0.5;
    return true;
  }

  function iceInView(cam) {
    if (!block3?.group) return false;
    cam.updateMatrixWorld();
    _inF.setFromMatrixPosition(block3.group.matrixWorld).applyMatrix4(cam.matrixWorldInverse);
    if (_inF.z > -1) return false;
    _inF.applyMatrix4(cam.projectionMatrix);
    return Math.abs(_inF.x) < 1.1 && Math.abs(_inF.y) < 1.1;
  }

  function computeHomeTarget(cam, len) {
    const cDist = _v.copy(iceCenter).sub(cam.position).dot(_camFwd);
    if (homeState.peek) {
      ndcBox.minX = ndcBox.minY = Infinity;
      ndcBox.maxX = ndcBox.maxY = -Infinity;
      for (let i = 0; i < 8; i++) {
        corner
          .set(i & 1 ? iceBox.max.x : iceBox.min.x, i & 2 ? iceBox.max.y : iceBox.min.y, i & 4 ? iceBox.max.z : iceBox.min.z)
          .project(cam);
        ndcBox.minX = Math.min(ndcBox.minX, corner.x);
        ndcBox.maxX = Math.max(ndcBox.maxX, corner.x);
        ndcBox.minY = Math.min(ndcBox.minY, corner.y);
        ndcBox.maxY = Math.max(ndcBox.maxY, corner.y);
      }
      const d = Math.max(cDist - iceRadius * 0.55, cDist * 0.5);
      const halfFov = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
      const p = (0.5 * len) / (d * halfFov * cam.aspect);
      const midY = (ndcBox.minY + ndcBox.maxY) * 0.5;
      let nx = homeState.side !== 0 ? (homeState.side > 0 ? ndcBox.maxX + p * 0.9 : ndcBox.minX - p * 0.9) : (ndcBox.minX + ndcBox.maxX) * 0.5 + p * 0.5;
      const ny = homeState.side !== 0 ? Math.max(-0.6, Math.min(0.6, midY + (ndcBox.maxY - ndcBox.minY) * 0.12)) : Math.min(ndcBox.maxY + p * cam.aspect * 0.55, 0.55);
      nx = Math.max(-0.82 + p, Math.min(0.82 - p, nx));
      target
        .copy(cam.position)
        .addScaledVector(_camFwd, d)
        .addScaledVector(_right, nx * halfFov * cam.aspect * d)
        .addScaledVector(_upv, ny * halfFov * d);
      const sgn = homeState.side !== 0 ? homeState.side : 1;
      hoverFwd.copy(_camFwd).negate().multiplyScalar(Math.cos(0.52)).addScaledVector(_right, -sgn * Math.sin(0.52));
      hoverFwd.y = 0;
      hoverFwd.normalize();
    } else {
      const sz = iceBox.getSize(_w);
      _v.copy(iceCenter).sub(cam.position).normalize();
      const fw = 0.5 * (sz.x * Math.abs(_v.x) + sz.y * Math.abs(_v.y) + sz.z * Math.abs(_v.z));
      const rw = 0.5 * (sz.x * Math.abs(_right.x) + sz.z * Math.abs(_right.z));
      target.copy(iceCenter).addScaledVector(_v, fw * 0.8 + 0.5 * len).addScaledVector(_right, homeState.side * 0.3 * rw);
      hoverFwd.copy(_right).multiplyScalar(homeState.side !== 0 ? -homeState.side : -1);
    }
    hoverSpot.copy(target);
  }

  function lapPoint(idx, out, school) {
    const pt = SCHOOL_LAPS[idx];
    if (!school?.ok) return out.copy(target);
    const halfFov = Math.tan(THREE.MathUtils.degToRad(activeCam.fov / 2));
    if (!school.portrait) {
      const rx = halfFov * 17 * activeCam.aspect * 0.72;
      const ry = halfFov * 17 * 0.62;
      lapLab.set(school.center.x + pt[0] * rx * 0.7, -85 + pt[1] * ry, pt[2]);
      return school.toWorld(lapLab, out);
    }
    const d = school._camPos.distanceTo(school.anchor) / school.s;
    lapLab.set(
      school.center.x + pt[0] * halfFov * d * activeCam.aspect * 0.72,
      school.center.y + pt[1] * halfFov * d * 0.22,
      school.center.z + 0.5 + pt[2]
    );
    return school.toWorld(lapLab, out);
  }

  function skipBirth() {
    if (birth) birth.skip();
    S.seeded = false;
    diveFrom.valid = false;
  }

  function enterSchoolLaps(school) {
    if (!S.seeded) {
      lapI = 0;
      lapNext = clock + params.lapRetarget;
      lapPoint(lapI, fromPt, school);
      lapPoint(lapI, lapPt, school);
      return;
    }
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < SCHOOL_LAPS.length; i++) {
      lapPoint(i, _v, school);
      const dist = _v.distanceTo(S.pos);
      const dirDot = _w.copy(_v).sub(S.pos).normalize().dot(S.fwd);
      const score = dist * (1.2 - 0.5 * dirDot);
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    lapI = bestIdx;
    lapNext = clock + params.lapRetarget;
    lapPoint(lapI, fromPt, school);
    lapPoint(lapI, lapPt, school);
  }

  function seedFish(cam) {
    S.pos.copy(target);
    tlVel.set(0, 0, 0);
    offset.set(0, 0, 0);
    S.fwd.copy(_right).negate();
    S.fwd.y = 0;
    if (S.fwd.lengthSq() < 1e-6) S.fwd.set(1, 0, 0);
    S.fwd.normalize();
    S.vel.set(0, 0, 0);
    S.speed = 0;
    S.sT = 0;
    S.aCur = 0;
    S.omega = 0;
    S.wY = 0;
    S.wP = 0;
    S.yawRate = 0;
    S.bank = 0;
    S.startleT = -10;
    S.mood = 'calm';
    hovering = false;
    camPrev.copy(cam.position);
    camQPrev.copy(cam.quaternion);
    tlPrev.copy(tl);
    S.seeded = true;
  }

  function turnToward(dir, maxRate, maxAngAcc, gain, hold, dt) {
    const curPitch = Math.asin(Math.max(-1, Math.min(1, S.fwd.y)));
    const curYaw = Math.atan2(S.fwd.x, S.fwd.z);
    const cosPitch = Math.max(0.5, Math.cos(curPitch));
    let dYaw = 0;
    let dPitch = 0;

    if (!hold && Math.hypot(dir.x, dir.z) > 1e-4) {
      dYaw = Math.atan2(dir.x, dir.z) - curYaw;
      dYaw -= Math.round(dYaw / 6.2831853) * 6.2831853;
      if (Math.abs(dYaw) > 2.6 && S.wY * dYaw < 0 && Math.abs(S.wY) > 0.3) {
        dYaw -= Math.sign(dYaw) * 6.2831853;
      }
      dPitch = Math.max(-pitchLim, Math.min(pitchLim, Math.asin(Math.max(-1, Math.min(1, dir.y))))) - curPitch;
    }

    const angErr = Math.hypot(dYaw * cosPitch, dPitch);
    const desiredSpeed = angErr > 1e-6 ? Math.min(maxRate, angErr * gain, Math.sqrt(2 * maxAngAcc * angErr)) : 0;
    const wyTarget = angErr > 1e-6 ? ((dYaw * cosPitch) / angErr) * desiredSpeed : 0;
    const wpTarget = angErr > 1e-6 ? (dPitch / angErr) * desiredSpeed : 0;

    let dwY = wyTarget - S.wY;
    let dwP = wpTarget - S.wP;
    const mag = Math.hypot(dwY, dwP);
    const cap = maxAngAcc * dt;
    if (mag > cap) {
      dwY *= cap / mag;
      dwP *= cap / mag;
    }
    S.wY += dwY;
    S.wP += dwP;

    let stepY = (S.wY / cosPitch) * dt;
    let stepP = S.wP * dt;
    if (!hold) {
      if (stepY * dYaw > 0 && Math.abs(stepY) > Math.abs(dYaw)) stepY = dYaw;
      if (stepP * dPitch > 0 && Math.abs(stepP) > Math.abs(dPitch)) stepP = dPitch;
    }
    let nextPitch = Math.max(-pitchLim, Math.min(pitchLim, curPitch + stepP));
    if (nextPitch === pitchLim || nextPitch === -pitchLim) S.wP = 0;
    const nextYaw = curYaw + stepY;
    const cp = Math.cos(nextPitch);
    S.fwd.set(Math.sin(nextYaw) * cp, Math.sin(nextPitch), Math.cos(nextYaw) * cp);
    S.omega = Math.hypot(S.wY, S.wP);
  }

  function stepLead(desired, len, dt) {
    leadD.copy(leadV);
    const prevSq = leadV.lengthSq();
    const n = 6;
    _w.set(0, 0, 0);
    if (desired) _w.copy(desired);
    _w.sub(leadV);
    leadVel.multiplyScalar(1 - 2 * n * dt).addScaledVector(_w, n * n * dt);
    const spd = leadVel.length();
    const cap = POOL_SPIRAL.leadRate * len;
    if (spd > cap) leadVel.multiplyScalar(cap / spd);
    leadV.addScaledVector(leadVel, dt);
    if (!desired && leadV.lengthSq() < 1e-8 && leadVel.lengthSq() < 1e-8) {
      leadV.set(0, 0, 0);
      leadVel.set(0, 0, 0);
    }
    if (leadV.lengthSq() > prevSq) leadD.subVectors(leadV, leadD);
    else leadD.set(0, 0, 0);
  }

  return {
    group,
    pivot,
    model,
    S,
    ptr,
    get bubbles() {
      return bubbles;
    },
    get bl() {
      return bl;
    },
    get poolTrip() {
      return poolTrip;
    },
    get poolDown() {
      return poolDown;
    },
    getSpine(hOut, mOut, tOut) {
      if (!builtOk) return;
      const sc = pivot.scale.x;
      const q = group.quaternion;
      const p = group.position;
      const bend = (u) =>
        uniforms.uAmp.value * (0.04 + 0.25 * u + 0.71 * u * u) * Math.sin(6.2831853 * uniforms.uWaveK.value * u - uniforms.uPhase.value) +
        uniforms.uTurn.value * u * u;
      hOut.set(0, 0, HEAD_Z).multiplyScalar(sc).applyQuaternion(q).add(p);
      mOut.set(bend(0.5), 0, (HEAD_Z + TAIL_Z) * 0.5).multiplyScalar(sc).applyQuaternion(q).add(p);
      tOut.set(bend(1), 0, TAIL_Z).multiplyScalar(sc).applyQuaternion(q).add(p);
    },
    update({ delta, elapsed, progress, depthMetres, cameraRig, scroll, atmosphere, lightField, school, waterline }) {
      if (!builtOk) return;
      if (birth && !birth.precomputed) birth.precompute();

      const dt = Math.min(delta / 1000, 0.05);
      const cam = cameraRig?.instance;
      if (!cam) return;
      activeCam = cam;
      clock += dt;

      const t = clamp01(progress);
      cam.updateMatrixWorld();
      basis(cam);

      const dive = cameraRig.getDiveInfo(diveInfo);
      if (!dive || !updateIceBounds(dt)) return;

      const prevTrip = trip;
      trip = !!scroll?.moving || Math.abs(cameraRig.vy) > 0.5;
      cruiseTo = false;
      poolTrip = false;
      gProg = 0;

      const wasArmed = homeState.armed;
      if (t >= dive.t0 - 0.002) homeState.armed = true;
      if (t < dive.b3First - 0.002) homeState.armed = false;
      if (homeState.armed && !wasArmed) {
        homeState.peek = false;
        homeState.arrived = false;
        homeState.until = 0;
        homeState.settled = -1;
        homeState.first = true;
      }

      const hasB3Pose = cameraRig.samplePose?.(dive.b3First, _b3Pos, _b3Look);
      const b3ViewPos = hasB3Pose ? _b3Pos : cam.position;
      const b3ViewDist = iceCenter.distanceTo(b3ViewPos);
      homeRest = Math.max(4, b3ViewDist - iceRadius * 0.5);
      const sStop = scroll.sigmaOfKind?.('s');
      const b3Stop = sStop != null && sStop >= 0 ? sStop - 1 : 8;
      homeBL = ((homeRest * BASE_LEN) / (17 * (sizes.width / sizes.height < 1 ? 1.9 : 1) - 0.5)) * 1.25;
      const schoolDist = school?.ok ? school._camPos.distanceTo(school.anchor) : 40;
      const schoolBL = school?.ok ? BASE_LEN * school.s : homeBL;
      diveSize = lerp(homeBL, schoolBL, clamp01((dive.y0 - cam.position.y) / Math.max(0.001, dive.y0 - dive.y1)));
      const heroBL = params.length * params.heroScale;

      // Birth lifecycle at Block 03
      let mode = 'swim';
      if (birth) {
        const sig = scroll.sigma;
        const sigS = scroll.sigmaS;
        const upLine = sig < b3Stop - 0.25;
        const settledAtB3 = scroll.settled && scroll.settledIndex === b3Stop;
        const divingDown = scroll.moving && scroll.dir > 0 && sigS > b3Stop + 0.02;

        if (birth.phase === 'inside' && !birthShown) {
          const camDist = cam.position.distanceTo(iceCenter);
          if ((camDist <= 3 * b3ViewDist && iceInView(cam)) || settledAtB3) {
            birthShown = true;
          } else if (t <= dive.t0 + 0.003) {
            mode = 'hide';
          }
        }

        if (mode !== 'hide') {
          if (birth.phase === 'inside') {
            if (upLine) {
              mode = iceInView(cam) ? 'crystal' : 'hide';
            } else if (settledAtB3) {
              birth.startBirth(cam, birth.births > 0);
              mode = 'crystal';
            } else if (t > dive.t0 + 0.003 && !iceInView(cam)) {
              skipBirth();
            } else if (sig > b3Stop - 0.35 && (divingDown || iceInView(cam))) {
              if (iceInView(cam) && t <= dive.t0 + 0.025) {
                birth.hurry();
                homeState.armed = true;
                mode = 'crystal';
              } else {
                skipBirth();
              }
            } else if (t > dive.t0 + 0.003) {
              skipBirth();
            } else {
              mode = iceInView(cam) ? 'crystal' : 'hide';
            }
          } else if (birth.phase === 'frozen' || birth.phase === 'wake') {
            if (upLine) {
              birth.toInside();
              birthShown = false;
            } else if (t > dive.t0 + 0.003 && !iceInView(cam)) {
              skipBirth();
            } else if (trip && scroll.dir > 0) {
              birth.hurry();
            }
            if (birth.phase !== 'done') mode = 'crystal';
          } else if (birth.phase === 'exit') {
            if (t > dive.t0 + 0.025 && !iceInView(cam)) {
              skipBirth();
            } else {
              mode = 'crystal';
            }
          } else if (birth.phase === 'done') {
            if (upLine && !iceInView(cam)) {
              birth.toInside();
              birthShown = false;
              mode = 'hide';
            }
          }
        }
        birth.tickFrost(dt);
      }

      let routeOk = mode !== 'hide';
      if (routeOk && !birth?.active && !homeState.armed && t < dive.t1) routeOk = false;

      if (routeOk) {
        const footStart = cameraRig.getFooterStartT();
        if (t <= dive.t0 + 0.003) {
          leg = 'home';
          phase = 0;
          sizeBL = homeBL;
          const isSettled = !!scroll?.settled && !trip;
          if (isSettled && homeState.settled < 0) homeState.settled = clock;
          if (!isSettled) homeState.settled = -1;
          if (!birth?.active) {
            if (homeState.first && homeState.settled >= 0 && clock - homeState.settled > params.firstPeek) {
              homeState.first = false;
              homeState.peek = true;
              homeState.arrived = false;
              homeState.side = Math.random() < 0.5 ? -1 : 1;
              tgtJump = true;
            }
            computeHomeTarget(cam, homeBL);
            cruiseTo = true;
          }
        } else if (t < dive.t1 - 0.003) {
          const u = clamp01((dive.y0 - cam.position.y) / Math.max(0.001, dive.y0 - dive.y1));
          if (leg !== 'dive') {
            diveFrom.valid = false;
            tripDir = u < 0.5 ? -1 : 1;
            hx.phi = 0;
            hx.prev = u;
            hx.dirT = hx.down = tripDir < 0 ? 1 : 0;
          }
          leg = 'dive';
          phase = 0;
          const du = u - hx.prev;
          hx.prev = u;
          hx.phi = Math.min(4, hx.phi + Math.abs(du));
          if (Math.abs(du) > 1e-5) hx.dirT = du > 0 ? 1 : 0;
          hx.down += (hx.dirT - hx.down) * Math.min(1, dt * 3);

          const len = lerp(homeBL, schoolBL, u);
          sizeBL = len;
          const dist = lerp(homeRest, schoolDist, u);
          const th = DIVE_SPIRAL.th0 + (tripDir < 0 ? 1 : -1) * Math.PI * (reduced ? 0 : hx.phi);
          const rad = DIVE_SPIRAL.R0 - DIVE_SPIRAL.Rk * Math.sin(Math.PI * (reduced ? 0 : u));
          const sx = DIVE_SPIRAL.x0 + rad * Math.cos(th);
          const sz = DIVE_SPIRAL.z0 + DIVE_SPIRAL.zk * rad * Math.sin(th);
          const sy = lerp(
            DIVE_SPIRAL.yUp + DIVE_SPIRAL.yUpK * (reduced ? 0 : 1 - u),
            DIVE_SPIRAL.yDown + DIVE_SPIRAL.yDownK * (reduced ? 0 : u),
            hx.down
          );
          if (!diveFrom.valid) {
            _v.copy(S.pos).sub(cam.position);
            diveFrom.set(_v.dot(_right) / len, _v.dot(_upv) / len, (dist - _v.dot(_camFwd)) / len);
            if (!S.seeded) diveFrom.set(sx, sy, sz);
            diveFrom.valid = true;
          }
          const blend = 1 - smoothstep(hx.phi, 0, 0.35);
          target
            .copy(cam.position)
            .addScaledVector(_camFwd, dist - lerp(sz, diveFrom.z, blend) * len)
            .addScaledVector(_right, lerp(sx, diveFrom.x, blend) * len)
            .addScaledVector(_upv, lerp(sy, diveFrom.y, blend) * len);
        } else {
          const b = footStart + 0.003;
          const jumpedIn = leg !== 'school' && leg !== 'footer';
          if (jumpedIn) {
            enterSchoolLaps(school);
          }
          const footSegIdx = scroll.stopCount - 2;
          const sig = scroll.sigma;
          const sigS = scroll.sigmaS;
          const inPoolSpan =
            footSegIdx >= 0 &&
            ((sig > footSegIdx + 0.002 && sig < footSegIdx + 0.998) ||
              (sig > footSegIdx - 0.6 && sig <= footSegIdx + 0.002 && sigS > footSegIdx + 0.002) ||
              (sig >= footSegIdx + 0.998 && sigS < footSegIdx + 0.998));
          const pTrip = !reduced && trip && inPoolSpan;

          if (!jumpedIn && !pTrip && (clock > lapNext || S.pos.distanceTo(lapPt) < params.lapArrive * (school?.s || 1))) {
            lapI = (lapI + 1) % SCHOOL_LAPS.length;
            lapNext = clock + params.lapRetarget;
            tgtJump = true;
          }
          lapPoint(lapI, lapPt, school);

          if (t <= b && !pTrip) {
            if (poolDiving) tgtJump = true;
            poolDiving = false;
            poolTrip = false;
            leg = 'school';
            phase = 1;
            sizeBL = schoolBL;
            target.copy(lapPt);
            fromPt.copy(lapPt);
            cruiseTo = !S.seeded || S.pos.distanceTo(target) < 2.2 * bl;
          } else {
            leg = 'footer';
            phase = 2;
            const E = clamp01((t - b) / Math.max(1e-4, 1 - b));
            gProg = E + (E * E * (3 - 2 * E) - E) * 0.4;
            poolTrip = pTrip;

            if (pTrip) {
              const u = clamp01((dive.y1 - cam.position.y) / Math.max(0.001, dive.y1 - dive.yF));
              if (!poolDiving) {
                diveFrom.valid = false;
                pxState.phi = 0;
                pxState.prev = u;
                pxState.s0 = scroll.dir < 0 ? -1 : 1;
                pxState.dirT = pxState.down = pxState.s0 > 0 ? 1 : 0;
                pxState.through = 0;
                pxState.rest0 = _v.copy(S.pos).sub(cam.position).dot(_camFwd);
              }
              poolDiving = true;
              const du = u - pxState.prev;
              pxState.prev = u;
              pxState.phi = Math.min(4, pxState.phi + Math.abs(du));
              if (Math.abs(du) > 1e-5) pxState.dirT = du > 0 ? 1 : 0;
              pxState.down += (pxState.dirT - pxState.down) * Math.min(1, dt * 3);
              poolDown = pxState.down > 0.5;

              const len = lerp(schoolBL, heroBL, u);
              sizeBL = len;
              const footDist = dive.footCam ? footerPos.distanceTo(dive.footCam) : schoolDist;
              const dist = lerp(pxState.rest0 * POOL_SPIRAL.restK, footDist, smoothstep(Math.min(1, pxState.phi), 0.25, 1));
              const th = DIVE_SPIRAL.th0 + pxState.s0 * Math.PI * pxState.phi;
              const rad = DIVE_SPIRAL.R0 - DIVE_SPIRAL.Rk * Math.sin(Math.PI * u);
              const sx = DIVE_SPIRAL.x0 + rad * Math.cos(th);
              const sz = DIVE_SPIRAL.z0 + DIVE_SPIRAL.zk * rad * Math.sin(th);
              const sy = lerp(
                POOL_SPIRAL.yUp + POOL_SPIRAL.yUpK * (1 - u),
                POOL_SPIRAL.yDown + POOL_SPIRAL.yDownK * u,
                pxState.down
              );
              if (!diveFrom.valid) {
                _v.copy(S.pos).sub(cam.position);
                diveFrom.set(_v.dot(_right) / len, _v.dot(_upv) / len, (dist - _v.dot(_camFwd)) / len);
                if (!S.seeded) diveFrom.set(sx, sy, sz);
                diveFrom.valid = true;
              }
              const takeBlend = 1 - smoothstep(Math.min(1, pxState.phi), 0, POOL_SPIRAL.take);
              target
                .copy(cam.position)
                .addScaledVector(_camFwd, dist - lerp(sz, diveFrom.z, takeBlend) * len)
                .addScaledVector(_right, lerp(sx, diveFrom.x, takeBlend) * len)
                .addScaledVector(_upv, lerp(sy, diveFrom.y, takeBlend) * len);

              if (cameraRig.samplePose(scroll.target, lead, poseL)) {
                lead.sub(cam.position).multiplyScalar(POOL_SPIRAL.leadK);
                const maxLead = POOL_SPIRAL.leadMax * len;
                if (lead.length() > maxLead) lead.multiplyScalar(maxLead / lead.length());
              } else {
                lead.set(0, 0, 0);
              }
              stepLead(lead, len, dt);
              target.add(leadV);

              const wtH = waterline ? waterline.heightLab(S.pos) : 0;
              const crossed = waterline && (pxState.down > 0.5 ? wtH < 0 : wtH > 0);
              pxState.through += ((crossed ? 1 : 0) - pxState.through) * Math.min(1, dt * 2.5);
              const dirFrac = u * pxState.down + (1 - u) * (1 - pxState.down);
              endPt.copy(lapPt).lerp(footerPos, pxState.down);
              target.lerp(endPt, Math.max(smoothstep(dirFrac, 0.6, 1), smoothstep(pxState.through, 0, 1)));
              if (pxState.down > 0.5) target.y = Math.max(target.y, footerPos.y - 0.1 * heroBL);
            } else {
              if (poolDiving) tgtJump = true;
              poolDiving = false;
              target.copy(fromPt).lerp(footerPos, gProg);
              sizeBL = lerp(schoolBL, heroBL, gProg);
            }
          }
        }
      }

      if (!poolTrip) stepLead(null, sizeBL, dt);

      if (!routeOk) {
        group.visible = false;
        S.seeded = false;
        bubbles?.update(dt, clock, scene.fog?.density || 0);
        return;
      }

      group.visible = true;

      if (birth?.active) {
        bl = (birth.phase === 'exit' ? sizeBL : homeBL) * birth.scaleNow;
        pivot.scale.setScalar(bl / LOCAL_LEN);
        wlSide = 0;
        const doneBirth = birth.step(dt, clock);
        if (doneBirth) {
          S.pos.copy(group.position);
          S.fwd.y = Math.max(-0.45, Math.min(0.45, S.fwd.y));
          S.fwd.normalize();
          S.speed = Math.max(0, S.vel.dot(S.fwd));
          S.sT = S.speed;
          S.aCur = 0;
          S.seeded = t <= dive.t0 + 0.025 || S.pos.distanceTo(cam.position) <= 60;
          hovering = false;
          diveFrom.valid = false;
          tgtJump = true;
        }
        camPrev.copy(cam.position);
        camQPrev.copy(cam.quaternion);
        group.updateMatrix();
        pivot.updateMatrix();
        group.updateMatrixWorld(true);
        bubbles?.update(dt, clock, scene.fog?.density || 0);
        updateLighting(dt);
        sizePrev = sizeBL;
        return;
      }

      // Swimming update
      const prevBL = bl;
      const ratio = sizePrev > 0 && leg === 'dive' ? sizeBL / sizePrev : 1;
      if (S.seeded) {
        if (leg === 'dive') {
          bl = blEase ? bl * ratio + (sizeBL - bl * ratio) * Math.min(1, dt * 5) : sizeBL;
          if (Math.abs(bl - sizeBL) < 0.01 * sizeBL) blEase = false;
        } else {
          bl += (sizeBL - bl) * Math.min(1, dt * 3);
        }
      } else {
        bl = sizeBL;
      }
      pivot.scale.setScalar(bl / LOCAL_LEN);

      if (S.seeded && prevBL > 1e-4 && (leg === 'dive' || (leg === 'home' && trip))) {
        const sc = leg === 'dive' ? ratio : 1;
        dq.copy(camQPrev).invert().premultiply(cam.quaternion);
        S.pos.sub(camPrev).applyQuaternion(dq).multiplyScalar(sc).add(cam.position);
        S.vel.applyQuaternion(dq).multiplyScalar(sc);
        S.fwd.applyQuaternion(dq);
        S.fwd.y = Math.max(-0.45, Math.min(0.45, S.fwd.y));
        S.fwd.normalize();
        S.speed *= sc;
        S.sT *= sc;
        S.aCur *= sc;
        offset.applyQuaternion(dq).multiplyScalar(sc);
        tlPrev.applyQuaternion(dq).multiplyScalar(sc);
      }

      if (trip && !prevTrip) {
        S.startleT = -10;
        S.mood = 'calm';
      }

      tl.copy(target).sub(cam.position).sub(leadV);
      if (S.seeded) {
        if (leg !== 'dive' && leg !== 'home') {
          _v.copy(cam.position).sub(camPrev);
          if (phase === 2 && !hovering && _v.y < 0) _v.y = Math.min(0, Math.max(_v.y, footerPos.y - 0.1 * bl - S.pos.y));
          S.pos.add(_v);
        }
        S.pos.add(leadD);
        if (dt > 0 && !tgtJump) {
          _w.copy(tl).sub(tlPrev).divideScalar(dt);
          tlVel.lerp(_w, Math.min(1, dt * 12));
        }
      } else {
        seedFish(cam);
      }
      camPrev.copy(cam.position);
      camQPrev.copy(cam.quaternion);
      tlPrev.copy(tl);
      tgtJump = false;

      // Pointer decay
      const bDecay = Math.exp(-dt * 9);
      ptr.vx *= bDecay;
      ptr.vy *= bDecay;
      if (!ptr.down && ptr.releaseAt > 0 && clock > ptr.releaseAt) {
        ptr.active = false;
        ptr.releaseAt = -1;
      }

      const vw = sizes.width;
      const vh = sizes.height;
      const Scomfort = 95 + 45 * Math.min(1, vw / 900);
      const Ccurious = 80 + 30 * Math.min(1, vw / 900);
      fishCenterWorld(_sc2);
      toScreen(_sc2, _sp);
      const ppw = ppwAt(_sc2);
      const capPx = capsulePx(S.pos);
      const interactive = ptr.active && !trip;

      let gap = Infinity;
      let ax = 0;
      let ay = 0;
      let approach = 0;
      let threat = 0;
      let ringPx = Scomfort;

      if (interactive) {
        const seg = segDist(ptr.x, ptr.y);
        let dx = seg.x - ptr.x;
        let dy = seg.y - ptr.y;
        let d = seg.d;
        if (d < 1) {
          dx = _sp.x - _sa.x;
          dy = _sp.y - _sa.y;
          const l = Math.hypot(dx, dy) || 1;
          dx = -dy / l;
          dy = dx / l;
          d = 1;
        }
        gap = d - capPx;
        ax = dx / d;
        ay = dy / d;
        approach = ptr.vx * ax + ptr.vy * ay;
        const pSpd = Math.hypot(ptr.vx, ptr.vy);
        threat = Math.max(approach, 0.6 * pSpd);
        ringPx = Scomfort + Math.min(150, threat * 0.14);
        S.stillT = pSpd < 40 ? S.stillT + dt : 0;

        if (ptr.fresh) {
          ptr.fresh = false;
          if (gap < Scomfort * 0.35 && clock - S.startleT > 1.8) startle(ax, ay);
        }
        if (clock - S.startleT > 1.8 && ((approach > 1100 && gap < ringPx * 0.6) || gap < 31)) {
          startle(ax, ay);
        }
      } else {
        S.stillT = 0;
        ptr.fresh = false;
      }

      const sinceStartle = clock - S.startleT;
      if (sinceStartle < 1.5) S.mood = 'flee';
      else if (interactive && gap < ringPx) S.mood = S.stillT > 2 ? 'curious' : 'alert';
      else if (interactive && S.stillT > 2.5 && gap < Scomfort * 2.5) S.mood = 'curious';
      else S.mood = 'calm';

      const fleeing = sinceStartle < 1.5 || S.mood === 'alert';
      let offSpeed = 0.6;
      if (S.mood === 'curious' && interactive) {
        const dCam = cam.position.distanceTo(_sc2);
        _w.set((ptr.x / vw) * 2 - 1, -(ptr.y / vh) * 2 + 1, 0.5)
          .unproject(cam)
          .sub(cam.position)
          .normalize()
          .multiplyScalar(dCam)
          .add(cam.position);
        const pull = (Ccurious + capPx) / ppw + (0.2 - _centerLocal.z) * pivot.scale.x;
        _w.addScaledVector(_right, ax * pull).addScaledVector(_upv, -ay * pull);
        offTarget.copy(_w).sub(target);
        if (offTarget.length() > bl) offTarget.multiplyScalar(bl / offTarget.length());
        offSpeed = 1.5;
      } else if (fleeing) {
        offTarget.copy(S.pos).sub(target);
        offSpeed = 8;
      } else {
        offTarget.set(0, 0, 0);
      }

      offset.lerp(offTarget, 1 - Math.exp(-dt * offSpeed));
      if (offset.length() > params.offsetMax * bl) offset.multiplyScalar((params.offsetMax * bl) / offset.length());
      tStar.copy(target).add(offset);

      const inHoverZone = ((phase === 2 && gProg > 0.999) || leg === 'home') && !fleeing;
      let hoverYaw = 0;
      if (inHoverZone) {
        if (leg === 'home') heroFwd.copy(hoverFwd);
        else {
          heroFwd.copy(cam.position).sub(footerPos);
          heroFwd.y = 0;
          if (heroFwd.lengthSq() < 1e-6) heroFwd.set(0, 0, 1);
          heroFwd.normalize().applyAxisAngle(WORLD_UP, 1.57);
        }
        const sp = HOVER_FIGURE8.speed * (reduced ? 0.5 : 1) / Math.max(0.15, Math.hypot(HOVER_FIGURE8.long * Math.cos(hoverT), 2 * HOVER_FIGURE8.wide * Math.cos(2 * hoverT)));
        hoverT = (hoverT + sp * dt) % 6.2831853;
        tStar
          .addScaledVector(heroFwd, HOVER_FIGURE8.long * Math.sin(hoverT) * bl)
          .addScaledVector(WORLD_UP, HOVER_FIGURE8.wide * Math.sin(2 * hoverT) * bl);
        heroSide
          .copy(heroFwd)
          .multiplyScalar(HOVER_FIGURE8.long * Math.cos(hoverT) * sp * bl)
          .addScaledVector(WORLD_UP, 2 * HOVER_FIGURE8.wide * Math.cos(2 * hoverT) * sp * bl);
        hoverYaw = HOVER_FIGURE8.sway * Math.sin(2 * hoverT) * (reduced ? 0.5 : 1);
      }

      _D.copy(tStar).sub(S.pos);
      const lagDist = _D.length();
      const lag = lagDist / bl;
      const tlSpeed = tlVel.length();

      if (leg === 'home' && !fleeing) {
        if (!homeState.arrived && lagDist < 0.35 * bl) {
          homeState.arrived = true;
          const [mn, mx] = homeState.peek ? params.peekHold : params.hideHold;
          homeState.until = clock + mn + Math.random() * (mx - mn);
        }
        if (homeState.arrived && clock > homeState.until && !homeState.first && (homeState.peek || homeState.settled >= 0)) {
          homeState.peek = !homeState.peek;
          homeState.arrived = false;
          tgtJump = true;
          if (homeState.peek) homeState.side = Math.random() < 0.5 ? -1 : 1;
        }
      }

      const wasHovering = hovering;
      hovering = inHoverZone && (hovering ? lagDist <= 1.2 * bl : lagDist < 0.6 * bl && S.speed < 0.2 * bl);
      if (wasHovering && !hovering) hoverEnd = clock;

      let chaseGain = params.chaseGain * (reduced ? 3 : 1);
      if (lag > params.lagMax) chaseGain *= Math.min(5, 1 + 2 * (lag - params.lagMax));
      _Vd.copy(tlVel).addScaledVector(_D, chaseGain);

      const parked = lagDist < 0.15 * bl && tlSpeed < 0.05 * bl;
      let holdTurn = false;
      if (hovering) {
        const vLen = S.vel.length() + 1e-6;
        const blend = smoothstep(S.vel.dot(heroFwd) / vLen, 0.1, 0.6);
        const yAng = Math.atan2(heroFwd.z * S.vel.x - heroFwd.x * S.vel.z, heroFwd.x * S.vel.x + heroFwd.z * S.vel.z);
        const yawOut = Math.max(-0.436, Math.min(HOVER_FIGURE8.yawMax, yAng)) * blend + hoverYaw * (1 - blend);
        const pitchOut = Math.max(-0.2, Math.min(0.2, Math.atan2(S.vel.y, Math.max(Math.hypot(S.vel.x, S.vel.z), 1e-4)))) * blend;
        _D.copy(heroFwd).applyAxisAngle(WORLD_UP, yawOut);
        _D.multiplyScalar(Math.cos(pitchOut)).setY(Math.sin(pitchOut));
      } else if (parked || _Vd.lengthSq() < 0.0025 * bl * bl) {
        _D.copy(fleeing && interactive ? S.escS : S.fwd);
        holdTurn = !(fleeing && interactive);
      } else {
        _D.copy(_Vd).normalize();
      }

      let maxGoalSpd = Math.min(_Vd.length(), Math.sqrt(2 * SWIM_PARAMS.brake * bl * Math.max(0, lagDist - 0.1 * bl)) + tlSpeed);
      if (parked) maxGoalSpd = 0;
      if (cruiseTo && !parked) {
        let cSpd = SWIM_PARAMS.cruise * bl * (0.75 + 0.25 * Math.sin(clock * 0.37));
        if (lagDist < 2.5 * (bl / BASE_LEN)) cSpd = lerp(SWIM_PARAMS.slow * bl, cSpd, lagDist / (2.5 * (bl / BASE_LEN)));
        maxGoalSpd = Math.min(maxGoalSpd, cSpd);
      }
      if (leg === 'dive') maxGoalSpd = Math.max(0.53 * bl, Math.min(2.02 * bl, 1.5 * lagDist));
      if (poolTrip) maxGoalSpd = Math.max(0.53 * bl, Math.min(POOL_SPIRAL.vMax * bl, 1.5 * lagDist));

      const wProx = interactive ? clamp01(1 - gap / (S.mood === 'curious' ? Ccurious : ringPx)) : 0;
      if (interactive && (wProx > 0 || sinceStartle < 1.5)) {
        chooseEscape(ax, ay, _esc, sinceStartle >= 0.6);
        S.escS.lerp(_esc, 1 - Math.exp(-dt * 7)).normalize();
        _D.lerp(S.escS, Math.min(1, wProx * 2.5 + (sinceStartle < 1.5 ? 1 : 0)));
      }
      _D.normalize();

      pitchLim += ((poolTrip ? POOL_PITCH : PITCH_LIMIT) - pitchLim) * Math.min(1, dt * 1.2);
      byK += ((poolTrip ? POOL_SPIRAL.byK : 1.05) - byK) * Math.min(1, dt * 1.2);

      const urgent = sinceStartle < 0.35 && !reduced;
      const alertMode = urgent || S.mood === 'flee' || (S.mood === 'alert' && wProx > 0.35);
      const travelMode = (reduced || tlSpeed > SWIM_PARAMS.cruise * 2 * bl || lag > 1 && !cruiseTo || leg === 'dive' || poolTrip) && !alertMode && !hovering;
      const agile = poolTrip ? POOL_SPIRAL.agile : 1;

      const tRate = urgent
        ? SWIM_PARAMS.turnStartle
        : alertMode
          ? lerp(SWIM_PARAMS.turnAlert, SWIM_PARAMS.turnUrg, wProx)
          : travelMode
            ? SWIM_PARAMS.turnTravel * agile
            : SWIM_PARAMS.turnCalm;
      const aAcc = urgent
        ? SWIM_PARAMS.angAccStartle
        : alertMode
          ? lerp(SWIM_PARAMS.angAccAlert, SWIM_PARAMS.angAccUrg, wProx)
          : travelMode
            ? SWIM_PARAMS.angAccTravel * agile
            : SWIM_PARAMS.angAccCalm;

      const prevFx = S.fwd.x;
      const prevFz = S.fwd.z;
      const turnAngle = S.fwd.angleTo(_D);
      turnToward(_D, tRate, aAcc, alertMode ? 6 : travelMode ? 4 : 3, holdTurn, dt);

      const cruise = SWIM_PARAMS.cruise * bl;
      let targetSpd = Math.min(maxGoalSpd, (lag > params.lagMax ? SWIM_PARAMS.ceiling : SWIM_PARAMS.sustain) * bl);
      if (S.mood === 'alert') targetSpd = Math.max(targetSpd, cruise * 1.15);
      if (sinceStartle < 1.5) {
        targetSpd = sinceStartle < 0.4 ? Math.max(targetSpd, SWIM_PARAMS.burst * bl) : Math.max(targetSpd, cruise * 1.2 + (SWIM_PARAMS.burst * bl - cruise * 1.2) * Math.exp(-(sinceStartle - 0.4) * 2.8));
      }
      if (!alertMode && leg !== 'dive' && !poolTrip) targetSpd *= 1 - 0.45 * smoothstep(turnAngle, 0.7, 2.2);

      const accRate = alertMode ? SWIM_PARAMS.accUrg * bl : (travelMode ? SWIM_PARAMS.accTravel * agile : SWIM_PARAMS.accCalm) * bl;
      if (hovering) {
        _v.copy(heroSide).addScaledVector(_D.copy(tStar).sub(S.pos), 1.5);
        S.vel.lerp(_v, Math.min(1, dt * 6));
        S.speed = Math.max(0, S.vel.dot(S.fwd));
        S.sT = S.speed;
        S.aCur *= Math.exp(-dt * 6);
      } else {
        S.sT += (targetSpd - S.sT) * Math.min(1, dt * (sinceStartle < 0.4 ? 60 : 10));
        const aReq = Math.max(-2.19 * bl, Math.min(accRate, (S.sT - S.speed) * 8));
        S.aCur += (aReq - S.aCur) * Math.min(1, dt * (sinceStartle < 0.4 ? 30 : 14));
        S.speed = Math.max(0, S.speed + S.aCur * dt);
        const latDamp = clock - hoverEnd < 0.5 ? 18 : 9;
        _lat2.copy(S.vel).addScaledVector(S.fwd, -S.vel.dot(S.fwd)).multiplyScalar(Math.exp(-dt * latDamp));
        S.vel.copy(S.fwd).multiplyScalar(S.speed).add(_lat2);
      }

      S.pos.addScaledVector(S.vel, dt);
      const yRate = !hovering && lagDist < 2 * bl && S.speed < 0.6 * bl && !fleeing ? Math.max(-0.2 * bl, Math.min(0.2 * bl, (tStar.y - S.pos.y) * 0.8)) : 0;
      trimV += (yRate - trimV) * Math.min(1, dt * 3);
      S.pos.y += trimV * dt;

      const instYaw = Math.atan2(prevFx * S.fwd.z - prevFz * S.fwd.x, prevFx * S.fwd.x + prevFz * S.fwd.z) / Math.max(dt, 1e-4);
      S.yawRate += (instYaw - S.yawRate) * Math.min(1, dt * 8);
      S.bank += (Math.max(-0.45, Math.min(0.45, S.yawRate * 0.2)) - S.bank) * Math.min(1, dt * 5);

      _w.copy(S.fwd);
      _w.y += Math.max(-0.9, Math.min(0.9, (cameraRig.vy || 0) * 0.016));
      _m.lookAt(_w.normalize(), _zero, WORLD_UP);
      group.quaternion.setFromRotationMatrix(_m).multiply(_q.setFromAxisAngle(_zAxis, S.bank));
      group.position.copy(S.pos);
      bobK += ((interactive ? 0.3 : 1) - bobK) * Math.min(1, dt * 3);
      group.position.y += Math.sin(clock * 0.9) * 0.04 * (bl / BASE_LEN) * bobK * motion;

      // Waterline breach & tail wake
      if (waterline?.live) {
        const side = waterline.heightLab(S.pos) < 0 ? -1 : 1;
        if (wlSide && side !== wlSide && !waterline.quietNow) {
          waterline.fishCross(S.pos.x, S.pos.z);
          burstBubbles(10);
        }
        wlSide = side;
      } else {
        wlSide = 0;
      }
      if (poolTrip && waterline) {
        _w.set(0, 0, -0.5 * bl).applyQuaternion(group.quaternion).add(S.pos);
        waterline.feedWake(_w);
        if (bubbles) {
          tailBub += dt * 14;
          const sc = bl / BASE_LEN;
          while (tailBub > 1) {
            tailBub -= 1;
            spawnLocalBubble(
              (Math.random() - 0.5) * 0.14,
              (Math.random() - 0.5) * 0.1,
              -0.8 - Math.random() * 0.25,
              (Math.random() - 0.5) * 0.25 * sc,
              (0.2 + Math.random() * 0.35) * sc,
              (Math.random() - 0.5) * 0.25 * sc,
              (0.012 + Math.random() * 0.016) * sc,
              1 + Math.random() * 0.9
            );
          }
        }
      }

      // Swim wave & fin animation uniforms
      const zn = S.speed / cruise;
      let cBend = 0;
      if (!reduced) {
        const ampB = S.startFast ? 0.16 : 0.34;
        if (sinceStartle < 0.07) cBend = -S.cSign * ampB * Math.sin(HALF_PI * (sinceStartle / 0.07));
        else if (sinceStartle < 0.27) cBend = -S.cSign * ampB * Math.cos((Math.PI * (sinceStartle - 0.07)) / 0.2);
      }
      uniforms.uTurn.value = Math.max(-0.3, Math.min(0.3, -S.yawRate * 0.09)) * (sinceStartle < 0.27 && !reduced ? 0.3 : 1) + cBend;
      const freq = (0.55 + 0.8 * Math.min(zn, 2.4) + (Math.max(0, S.aCur) / bl) * 0.27) * params.freqMul;
      phaseAcc = (phaseAcc + 6.2831853 * freq * dt) % 628.31853;
      const wAmp = Math.min(0.2, 0.045 + 0.05 * Math.min(zn, 2) + Math.abs(S.yawRate) * 0.012) * (reduced ? 0.5 : 1) * params.ampMul;
      uniforms.uAmp.value += (wAmp - uniforms.uAmp.value) * Math.min(1, dt * 4);
      uniforms.uPhase.value = phaseAcc;
      const pSlow = clamp01((1.3 - zn - 0.25) / 0.75) * 0.75 + 0.25;
      finPhase = (finPhase + 6.2831853 * (1.1 + 0.6 * pSlow) * dt) % 628.31853;
      uniforms.uFinPhase.value = finPhase;
      uniforms.uPecAmp.value = (0.05 + 0.08 * pSlow) * (reduced ? 0.5 : 1);
      uniforms.uFinAmp.value = (0.06 + 0.06 * Math.min(zn, 1.6)) * (reduced ? 0.5 : 1);
      uniforms.uTime.value = clock;

      // Ambient & fast-dive bubbles
      if (bubbles && group.visible) {
        const camVy = Math.abs(cameraRig.vy || 0);
        if (trip && camVy > 6) bubTrail += dt * Math.min(14, camVy * 0.25);
        if (sinceStartle > 0.1 && sinceStartle < 0.6) bubTrail += dt * 20;
        const sc = bl / BASE_LEN;
        while (bubTrail > 1) {
          bubTrail -= 1;
          spawnLocalBubble(
            (Math.random() - 0.5) * 0.3,
            (Math.random() - 0.5) * 0.3,
            -0.9,
            (Math.random() - 0.5) * 0.3 * sc,
            0.15 * sc,
            (Math.random() - 0.5) * 0.3 * sc,
            (0.01 + Math.random() * 0.015) * bl,
            0.9 + Math.random() * 0.8
          );
        }
        if (S.mood === 'calm' && clock > nextIdleBubble) {
          const n = 1 + ((Math.random() * 2) | 0);
          for (let i = 0; i < n; i++) spawnLocalBubble(0, -0.06, 0.68, 0, 0.25 * sc, 0, (0.011 + Math.random() * 0.011) * bl, 2.4);
          nextIdleBubble = clock + 5 + Math.random() * 5;
        }
      }
      bubbles?.update(dt, clock, scene.fog?.density || 0);
      updateLighting(dt);

      group.updateMatrix();
      pivot.updateMatrix();
      group.updateMatrixWorld(true);
      sizePrev = sizeBL;

      function updateLighting(d) {
        const dirL = atmosphere?.directionalLight;
        if (dirL) {
          _keyDir.copy(dirL.position).sub(dirL.target.position);
          if (_keyDir.lengthSq() > 1e-8) uniforms.uKeyDir.value.copy(_keyDir.normalize());
        }
        uniforms.uCaus.value = causticU?.uCausticGain ? causticU.uCausticGain.value / CAUSTIC_PEAK_GAIN : 0;
        let pocket = 0;
        if (atmosphere?.pockets) {
          for (let i = 0; i < atmosphere.pockets.length; i += 2) {
            const sp = atmosphere.pockets[i];
            const live = sp.userData.live || 0;
            if (live < 0.001) continue;
            const sig = sp.scale.x * 0.22;
            pocket += live * Math.exp(-S.pos.distanceToSquared(sp.position) / (2 * sig * sig));
          }
        }
        if (lightField?.shaftAt && cam && lightField.shaftGain > 0.002) {
          _shaftQ.copy(S.pos).project(cam);
          if (_shaftQ.z < 1) {
            pocket += Math.min(1.4, lightField.shaftAt(_shaftQ.x * 0.5 + 0.5, _shaftQ.y * 0.5 + 0.5) * 1.6) * Math.max(0, 1 - (depthMetres || 0) / 1200);
          }
        }
        uniforms.uPocket.value += (Math.min(1, pocket) - uniforms.uPocket.value) * Math.min(1, d * 3);
      }
    },
    dispose() {
      window.removeEventListener('pointermove', onPtrMove);
      window.removeEventListener('pointerdown', onPtrDown);
      window.removeEventListener('pointerup', onPtrUp);
      window.removeEventListener('pointercancel', onPtrUp);
      window.removeEventListener('pointerout', onPtrOut);
      window.removeEventListener('blur', onBlur);
      bubbles?.dispose();
      birth?.dispose();
      scene.remove(group);
      material.dispose();
    },
  };
}
