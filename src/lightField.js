import * as THREE from 'three';
import { LAYERS, clamp01, lerp, setVolumetricBlend, smoothstep } from './utils.js';

const SUN_UV = [-0.32, 2.7];
const BEAMS = [
  [0.03, 0.03, 0.55, 0.3],
  [0.11, 0.016, 0.85, 1.9],
  [0.19, 0.04, 0.7, 4.1],
  [0.27, 0.014, 1, 2.2],
  [0.35, 0.032, 0.62, 5.3],
  [0.44, 0.02, 0.9, 0.9],
  [0.53, 0.044, 0.55, 3.6],
  [0.62, 0.015, 0.78, 6],
  [0.72, 0.028, 0.6, 1.4],
  [0.83, 0.018, 0.45, 2.8],
];
const BEAM_COUNT = BEAMS.length;
const RAY_LINEAR = 0.27;
const TAU = Math.PI * 2;

function createAuroraCursor({ renderer, caps, sizes }) {
  const tier = caps.ceiling ?? caps.tier;
  const enabled = !caps.reducedMotion && tier !== 'low' && !!renderer;
  const res = !caps.isMobile && tier === 'high' ? 256 : 128;

  const ndc = new THREE.Vector2(0.5, 0.5);
  const prevNdc = new THREE.Vector2(0.5, 0.5);
  let seen = false;
  let speed = 0;
  let prevProg = 0;
  let drift = 0;

  if (!enabled) {
    return {
      enabled: false,
      texture: null,
      drift: 0,
      update() {},
      dispose() {},
    };
  }

  const rtOpts = {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
  };
  let readRt = new THREE.WebGLRenderTarget(res, res, rtOpts);
  let writeRt = new THREE.WebGLRenderTarget(res, res, rtOpts);

  const mat = new THREE.ShaderMaterial({
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2D uPrev;
      uniform vec2 uCursor;
      uniform float uRadius;
      uniform float uIntensity;
      uniform float uDecay;
      uniform vec2 uAdvect;
      uniform float uAspect;
      varying vec2 vUv;
      void main() {
        float prev = texture2D(uPrev, vUv - uAdvect).r * uDecay;
        vec2 d = (vUv - uCursor) * vec2(uAspect, 1.0);
        float splat = exp(-dot(d, d) / (uRadius * uRadius)) * uIntensity;
        gl_FragColor = vec4(clamp(prev + splat, 0.0, 4.0), 0.0, 0.0, 1.0);
      }
    `,
    uniforms: {
      uPrev: { value: null },
      uCursor: { value: new THREE.Vector2(0.5, 0.5) },
      uRadius: { value: 0.12 },
      uIntensity: { value: 0 },
      uDecay: { value: 0.965 },
      uAdvect: { value: new THREE.Vector2(0, 0.0012) },
      uAspect: { value: sizes.width / Math.max(1, sizes.height) },
    },
    depthTest: false,
    depthWrite: false,
  });

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(quadGeo, mat);
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const prevTarget = renderer.getRenderTarget();
  for (const rt of [readRt, writeRt]) {
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0, 1);
    renderer.clear(true, false, false);
  }
  renderer.setRenderTarget(prevTarget);

  const onMove = (e) => {
    ndc.x = e.clientX / Math.max(1, window.innerWidth);
    ndc.y = 1 - e.clientY / Math.max(1, window.innerHeight);
    seen = true;
  };
  window.addEventListener('pointermove', onMove, { passive: true });

  return {
    enabled: true,
    get texture() {
      return readRt.texture;
    },
    get drift() {
      return drift;
    },
    update(active, deltaMs, scrollProgress) {
      const u = mat.uniforms;
      u.uAspect.value = sizes.width / Math.max(1, sizes.height);
      const dt60 = Math.min(Math.max(deltaMs / 1000, 0), 0.1) * 60;

      let instSpeed = 0;
      if (seen) {
        instSpeed = ndc.distanceTo(prevNdc) / Math.max(dt60, 0.001);
        prevNdc.copy(ndc);
      }
      speed += (Math.min(instSpeed, 0.08) - speed) * (1 - Math.pow(0.65, dt60));

      let scrollSplat = 0;
      if (caps.isMobile) {
        scrollSplat = Math.min((Math.abs(scrollProgress - prevProg) / Math.max(dt60, 0.001)) * 26, 0.32);
        prevProg = scrollProgress;
      }

      if (!active && speed < 1e-4 && scrollSplat < 0.001) return;

      u.uPrev.value = readRt.texture;
      u.uCursor.value.copy(ndc);
      u.uIntensity.value = Math.max(clamp01(speed * 18 * 1.1) * 1.1, scrollSplat) * dt60;
      // Preserve exact cap [0, 1.1] from original
      u.uIntensity.value = Math.max(Math.min(1.1, Math.max(0, speed * 18)), scrollSplat) * dt60;
      u.uDecay.value = Math.pow(0.965, dt60);
      u.uAdvect.value.y = 0.0012 * dt60;
      drift = (drift + 0.0012 * dt60) % 64;

      const rtPrev = renderer.getRenderTarget();
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget(writeRt);
      renderer.render(quad, ortho);
      renderer.setRenderTarget(rtPrev);
      renderer.autoClear = autoClear;

      const tmp = readRt;
      readRt = writeRt;
      writeRt = tmp;
    },
    dispose() {
      window.removeEventListener('pointermove', onMove);
      readRt.dispose();
      writeRt.dispose();
      quadGeo.dispose();
      mat.dispose();
    },
  };
}

export function createLightField({ scene, renderer, caps, sizes }) {
  const motion = caps.reducedMotion ? 0 : 1;
  const beams = new Float32Array(BEAM_COUNT * 4);
  const beamVecs = Array.from({ length: BEAM_COUNT }, () => new THREE.Vector4());
  const shaftNow = new Float32Array(BEAM_COUNT * 4);

  let beamAspect = 0;
  let shaftTime = 0;
  let shaftDrift = 1;
  let shaftGain = 0;

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    fog: false,
    uniforms: {
      uTime: { value: 0 },
      uMotion: { value: motion },
      uSun: { value: new THREE.Vector2(SUN_UV[0], SUN_UV[1]) },
      uAspect: { value: sizes.width / Math.max(1, sizes.height) },
      uGain: { value: 0 },
      uB: { value: beamVecs },
      uLin: { value: RAY_LINEAR },
      uVeil: { value: 0 },
      uCore: { value: new THREE.Color('#e8f4ff') },
      uFall: { value: new THREE.Color('#9fc4e8') },
      uAurGreen: { value: new THREE.Color('#3fe0a0') },
      uAurViolet: { value: new THREE.Color('#a06bff') },
      uAurCyan: { value: new THREE.Color('#5fd4c8') },
      uCursorTex: { value: null },
      uCursorGain: { value: 0 },
      uCursorViolet: { value: 0 },
      uCurDrift: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.99985, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime, uMotion, uAspect, uGain, uLin, uVeil;
      uniform vec2 uSun;
      uniform vec4 uB[${BEAM_COUNT}];
      uniform vec3 uCore, uFall, uAurGreen, uAurViolet, uAurCyan;
      uniform sampler2D uCursorTex;
      uniform float uCursorGain, uCursorViolet, uCurDrift;
      varying vec2 vUv;

      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float vnoise1(float x, float seed) {
        float i = floor(x), f = fract(x);
        f = f * f * (3.0 - 2.0 * f);
        return mix(hash(vec2(i, seed)), hash(vec2(i + 1.0, seed)), f);
      }

      vec3 auroraColor(float s, float t, float seed) {
        float m = vnoise(vec2(s * 0.55 + seed, t * 0.04));
        vec3 c = mix(uAurGreen, uAurCyan, smoothstep(0.0, 0.55, m));
        return mix(c, uAurViolet, smoothstep(0.5, 1.0, m));
      }

      float ribbon(vec2 q, vec2 dir, float center, float width, float t, float seed) {
        vec2 perp = vec2(-dir.y, dir.x);
        float s = dot(q, dir);
        float u = dot(q, perp);
        float c = center + 0.025 * sin(t * 6.2832 / 23.0 + seed) + 0.016 * sin(t * 6.2832 / 37.0 + seed * 2.7);
        float flow = 0.04 * t;
        float wN = (vnoise(vec2(s * 0.9 + seed * 11.0 - flow, u * 3.0)) - 0.5) * 0.18
                 + (vnoise(vec2(s * 2.2 + seed * 5.0 + flow * 0.6, u * 6.0)) - 0.5) * 0.08;
        float du = u - c + wN;
        float band = exp(-du * du / (width * width));
        float lum = 0.45 + 0.55 * vnoise(vec2(s * 1.4 - flow, du * 5.0 + seed));
        return band * lum;
      }

      void main() {
        float t = uTime * 0.001 * uMotion;
        vec3 col = uFall;
        float a = 0.0;

        if (uGain > 0.002 && vUv.y > 0.08) {
          vec2 p = (vUv - uSun) * vec2(uAspect, 1.0);
          float r = length(p);
          float ang = atan(p.y, p.x);
          float iw = 1.0 / (1.0 + 0.9 * max(r - 1.55, 0.0));
          float acc = 0.0;
          for (int i = 0; i < ${BEAM_COUNT}; i++) {
            vec4 b = uB[i];
            float d = (ang - b.x) * b.y * iw;
            if (abs(d) > 3.0 || vUv.y <= b.w) continue;
            float fi = float(i);
            float fil = abs(d) < 2.0 ? 0.80 + 0.20 * vnoise1((ang - b.x) * 360.0 + fi * 7.31, fi * 3.1) : 0.90;
            acc += b.z * exp(-d * d) * fil * smoothstep(b.w, 0.94, vUv.y);
          }
          float I = acc * uGain;
          col = mix(uFall, uCore, smoothstep(0.15, 0.75, I / uGain));
          a = min(I, 0.08) * uLin;
        }

        if (uVeil > 0.0005 || uCursorGain > 0.0005) {
          vec2 q = vec2(vUv.x * uAspect, vUv.y);
          vec2 d1 = normalize(vec2(1.0, 0.18));
          vec2 d2 = normalize(vec2(1.0, -0.12));
          vec2 d3 = normalize(vec2(1.0, 0.3));
          float r1 = ribbon(q, d1, 0.62, 0.085, t, 1.0);
          float r2 = ribbon(q, d2, 0.38, 0.11, t, 4.2) * 0.8;
          float r3 = ribbon(q, d3, 0.5, 0.07, t, 8.5) * 0.65;
          float v = r1 + r2 + r3;
          float aV = min(v * uVeil, 0.06);
          vec3 colV = (auroraColor(dot(q, d1), t, 1.0) * r1
                     + auroraColor(dot(q, d2), t, 4.2) * r2
                     + auroraColor(dot(q, d3), t, 8.5) * r3) / max(v, 1e-4);
          colV = mix(colV, uCore, 0.08);

          float ce = texture2D(uCursorTex, vUv).r * uCursorGain;
          float shape = 0.9 + 0.1 * clamp(v * 6.0, 0.0, 1.0);
          float rays = 0.7 + 0.3 * vnoise(vec2(vUv.x * uAspect * 24.0, (vUv.y - uCurDrift) * 1.3 + 17.0));
          float aCur = min(ce * 0.07 * shape * rays, 0.07);
          vec3 colCur = auroraColor(vUv.x * 5.5 + vUv.y * 2.0, t, 3.3);
          colCur = mix(colCur, uAurViolet, uCursorViolet);
          colCur *= 0.48 / max(dot(colCur, vec3(0.2126, 0.7152, 0.0722)), 0.05);

          float aT = a + aV + aCur;
          col = (col * a + colV * aV + colCur * aCur) / max(aT, 1e-4);
          a = min(aT, 0.15);
          a = max(a + (hash(gl_FragCoord.xy) - 0.5) / 255.0 * clamp(aCur * 500.0, 0.0, 1.0), 0.0);
        }

        if (a < 0.0005) discard;
        gl_FragColor = vec4(col, a);
      }
    `,
  });
  setVolumetricBlend(material);

  const auroraCursor = createAuroraCursor({ renderer, caps, sizes });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -2;
  mesh.layers.set(LAYERS.VOLUMETRIC);
  scene.add(mesh);

  function layoutBeams(aspect) {
    beamAspect = aspect;
    const zoom = Math.min(2, Math.max(1, 1.2 / aspect));
    shaftDrift = Math.min(1, (zoom * aspect) / 1.6);
    BEAMS.forEach(([x, width, level, phase], idx) => {
      const dx = (x - SUN_UV[0]) * aspect;
      const dy = 1 - SUN_UV[1];
      const dist = Math.hypot(dx, dy);
      beams.set([Math.atan2(dy, dx), (width * zoom * aspect) / dist, level, phase], idx * 4);
    });
  }

  function stepShafts(t) {
    for (let i = 0; i < BEAM_COUNT; i++) {
      const baseAng = beams[i * 4];
      const baseW = beams[i * 4 + 1];
      const baseLvl = beams[i * 4 + 2];
      const phase = beams[i * 4 + 3];

      shaftNow[i * 4] =
        baseAng +
        shaftDrift *
          (0.0012 * Math.sin((t * TAU) / (13 + 2.3 * i) + phase) +
            0.0007 * Math.sin((t * TAU) / (21 + 3.1 * i) + phase * 1.7));
      shaftNow[i * 4 + 1] = 1 / baseW;
      shaftNow[i * 4 + 2] = baseLvl * (0.96 + 0.04 * Math.sin((t * TAU) / (29 + 5 * i) + phase * 2.3));
      shaftNow[i * 4 + 3] = 0.08 + 0.26 * ((phase * 0.37) % 1);
      beamVecs[i].set(shaftNow[i * 4], shaftNow[i * 4 + 1], shaftNow[i * 4 + 2], shaftNow[i * 4 + 3]);
    }
  }

  return {
    mesh,
    material,
    shaftNow,
    get shaftGain() {
      return shaftGain;
    },
    get shaftAspect() {
      return beamAspect;
    },
    shaftAt(u, v) {
      const sx = (u - SUN_UV[0]) * beamAspect;
      const sy = v - SUN_UV[1];
      const r = Math.hypot(sx, sy);
      const ang = Math.atan2(sy, sx);
      const iw = 1 + 0.9 * Math.max(r - 1.55, 0);
      let acc = 0;
      for (let i = 0; i < BEAM_COUNT; i++) {
        const q = ((ang - shaftNow[i * 4]) * shaftNow[i * 4 + 1]) / iw;
        if (Math.abs(q) > 3) continue;
        const fadeStart = shaftNow[i * 4 + 3];
        const env = Math.min(1, Math.max(0, (v - fadeStart) / (0.94 - fadeStart)));
        acc += shaftNow[i * 4 + 2] * Math.exp(-q * q) * env * env * (3 - 2 * env);
      }
      return acc;
    },
    update({ elapsed, delta, progress, depthMetres }) {
      const u = material.uniforms;
      u.uTime.value = elapsed;
      const aspect = sizes.width / Math.max(1, sizes.height);
      u.uAspect.value = aspect;
      if (aspect !== beamAspect) layoutBeams(aspect);
      if (motion) shaftTime += Math.min(Math.max(delta / 1000, 0), 0.1);
      stepShafts(shaftTime);

      const m = Math.max(0, depthMetres || 0);
      shaftGain = 0.06 * Math.exp(-m / 520);
      u.uGain.value = shaftGain > 0.002 ? shaftGain : 0;

      const veilEnvelope = smoothstep(progress, 0.18, 0.38) * (1 - smoothstep(progress, 0.58, 0.68));
      u.uVeil.value = caps.tier === 'low' ? 0 : 0.055 * veilEnvelope;

      let cursorGain = lerp(1, 0.55, smoothstep(progress, 0.45, 0.6));
      cursorGain = lerp(cursorGain, 0.78, smoothstep(progress, 0.66, 0.84));
      auroraCursor.update(cursorGain > 0.005, delta, progress);

      u.uCursorTex.value = auroraCursor.texture;
      u.uCursorGain.value = auroraCursor.texture ? cursorGain : 0;
      u.uCurDrift.value = auroraCursor.drift;
      u.uCursorViolet.value = 0.45 * smoothstep(progress, 0.62, 0.92);

      mesh.visible = u.uGain.value + u.uVeil.value + u.uCursorGain.value > 5e-4;
    },
    dispose() {
      auroraCursor.dispose();
      scene.remove(mesh);
      mesh.geometry.dispose();
      material.dispose();
    },
  };
}
