import * as THREE from 'three';
import { GPUComputationRenderer } from 'three/addons/misc/GPUComputationRenderer.js';
import { LAYERS, clamp01, setVolumetricBlend, smoothstep } from './utils.js';

const SCHOOL_POS_ANCHOR = new THREE.Vector3(0, -85, 17);
const CENTER_DESKTOP = new THREE.Vector3(0, -85, -0.5);
const CENTER_MOBILE = new THREE.Vector3(0, -85, -0.5);

const GRID_BY_CEILING = { high: 96, mid: 80, low: 56 };
const COUNT_BY_TIER = { high: 9216, mid: 6400, low: 3136 };
const SPARK_CAP = 160;

const POS_SHADER = /* glsl */ `
  uniform float uDt, uTurn;
  void main() {
    vec2 uv = gl_FragCoord.xy / resolution.xy;
    if (uv.x < 0.5) {
      vec4 p = texture2D(texturePosition, uv);
      vec3 v = texture2D(textureVelocity, uv).xyz;
      p.xyz += v * uDt;
      gl_FragColor = p;
    } else {
      vec4 H = texture2D(texturePosition, uv);
      vec3 v = texture2D(textureVelocity, uv - vec2(0.5, 0.0)).xyz;
      float sp = length(v);
      float k = (1.0 - exp(-uDt * uTurn)) * smoothstep(0.03, 0.3, sp);
      vec3 n = mix(H.xyz, v / max(sp, 1e-5), k);
      float nl = length(n);
      gl_FragColor = vec4(nl > 1e-3 ? n / nl : H.xyz, mix(H.w, sp, 1.0 - exp(-uDt * 4.0)));
    }
  }
`;

const VEL_SHADER = /* glsl */ `
  uniform float uDt, uTime, uMill, uFlow;
  uniform vec3 uCenter, uOrigin;
  uniform vec3 uSpine[3];
  uniform vec3 uFishVel;
  uniform float uFishR, uFishF;
  uniform mat4 uVP;
  uniform float uAspect;
  uniform vec3 uCamR, uCamU;
  uniform vec2 uH0, uH1, uHv;
  uniform float uThreat, uHandF;
  uniform vec4 uWave[4];

  vec3 flow(vec3 p, float t) {
    return vec3(
      sin(p.y * 0.9 + t * 0.7) + sin(p.z * 1.3 - t * 0.4),
      sin(p.z * 0.8 + t * 0.5) * 0.5,
      sin(p.x * 1.1 - t * 0.6) + sin(p.y * 1.4 + t * 0.3)
    );
  }

  void main() {
    vec2 uv = gl_FragCoord.xy / resolution.xy;
    if (uv.x >= 0.5) { gl_FragColor = vec4(0.0); return; }

    vec4 P = texture2D(texturePosition, uv);
    vec4 V4 = texture2D(textureVelocity, uv);
    vec3 p = P.xyz + uOrigin;
    vec3 v = V4.xyz;
    float fright = V4.w * exp(-uDt * 1.7);
    float rnd = P.w;

    // Swirling 3D toroidal bait-ball vortex around a tilted axis
    vec3 ctr = uCenter + vec3(sin(uTime * 0.13) * 1.1, sin(uTime * 0.17) * 0.45, cos(uTime * 0.11) * 0.7);
    vec3 rp = p - ctr;
    float ct = cos(0.28), st = sin(0.28);
    vec3 q = vec3(rp.x, rp.y * ct - rp.z * st, rp.y * st + rp.z * ct);
    float r = length(q.xz) + 1e-4;
    float a = atan(q.z, q.x);
    float r1 = fract(rnd * 7.131), r2 = fract(rnd * 3.713), r3 = fract(rnd * 9.173);
    float R = (0.7 + 3.0 * sqrt(r1)) * (1.0 + 0.22 * sin(a * 3.0 + uTime * 0.35 + q.y * 0.6));
    float yT = ((r2 - 0.5) + (r3 - 0.5)) * 3.0 * (1.0 - 0.45 * r1) + sin(a * 2.0 - uTime * 0.3) * 0.4;
    vec3 tangQ = vec3(-q.z, 0.0, q.x) / r * uMill * (1.25 - 0.45 * r1);
    vec3 radQ = -vec3(q.x, 0.0, q.z) / r * (r - R) * 0.8;
    vec3 mQ = tangQ + radQ + vec3(0.0, (yT - q.y) * 0.7, 0.0);
    vec3 desired = vec3(mQ.x, mQ.y * ct + mQ.z * st, -mQ.y * st + mQ.z * ct);
    desired += flow(p * 0.35 + rnd * 3.0, uTime * 0.6) * 0.55 * uFlow;

    vec3 acc = (desired - v) * 1.6;

    // Goldfish parts the school
    for (int i = 0; i < 3; i++) {
      vec3 d = p - uSpine[i];
      float dl = length(d) + 1e-4;
      float f = 1.0 - smoothstep(0.0, uFishR, dl);
      acc += (d / dl) * f * f * uFishF + uFishVel * f * 0.6;
    }

    // Cursor sweep carves a lane in screen space and triggers silver flank flashes
    vec4 cs = uVP * vec4(p, 1.0);
    vec2 s = cs.xy / max(cs.w, 1e-3);
    s.x *= uAspect;
    if (uThreat > 0.01) {
      vec2 ab = uH0 - uH1;
      float l2 = dot(ab, ab);
      float h = l2 > 1e-6 ? clamp(dot(s - uH1, ab) / l2, 0.0, 1.0) : 1.0;
      vec2 dv = s - (uH1 + ab * h);
      float dd = length(dv) + 1e-5;
      float rad = mix(0.045, 0.11, uThreat) * (0.7 + 0.6 * r3);
      float f = pow(1.0 - smoothstep(0.0, rad, dd), 1.5) * uThreat * mix(0.35, 1.0, h) * (0.65 + 0.7 * r2);
      vec2 m = length(uHv) > 1e-3 ? normalize(uHv) : normalize(ab + vec2(1e-5, 0.0));
      vec2 pr = vec2(-m.y, m.x);
      pr *= dot(dv, pr) >= 0.0 ? 1.0 : -1.0;
      float ahead = clamp(dot(s - uH0, m) / rad, 0.0, 1.0);
      vec2 push = normalize(pr + m * ahead * 0.8 + (dv / dd) * 0.25);
      acc += (uCamR * push.x + uCamU * push.y) * f * uHandF;
      fright = max(fright, f * 1.2);
    }

    // Expanding alarm rings
    for (int k = 0; k < 4; k++) {
      vec4 W = uWave[k];
      float age = uTime - W.z;
      if (W.w <= 0.0 || age < 0.0 || age > 2.2) continue;
      vec2 dw = s - W.xy;
      float dl = length(dw) + 1e-5;
      float front = age * 0.62 + (r1 - 0.5) * 0.05;
      float band = exp(-pow((dl - front) / 0.11, 2.0)) * W.w * exp(-dl * 0.9) * (1.0 - age / 2.2);
      acc += (uCamR * dw.x + uCamU * dw.y) / dl * band * 5.0;
      fright = max(fright, band * 1.5);
    }

    v += acc * uDt;
    float sp = length(v) + 1e-5;
    float minS = 1.1 * uMill * 0.5;
    float maxS = 7.5;
    v *= clamp(sp, minS, maxS) / sp;
    gl_FragColor = vec4(v, clamp(fright, 0.0, 1.0));
  }
`;

const FISH_RENDER_VERT = /* glsl */ `
  attribute vec2 aRef;
  uniform sampler2D tPos, tVel;
  uniform float uTime, uSize, uRoll, uVis, uTail, uResY;
  uniform vec3 uCenter, uOrigin;
  varying vec3 vN, vW;
  varying float vY, vR, vAO, vFr, vSub;

  void main() {
    vec4 P = texture2D(tPos, aRef);
    P.xyz += uOrigin;
    vec4 V4 = texture2D(tVel, aRef);
    vec4 Hd = texture2D(tPos, aRef + vec2(0.5, 0.0));
    vec3 f = normalize(Hd.xyz + vec3(1e-4, 0.0, 0.0));
    vec3 s0 = normalize(cross(vec3(0.0, 1.0, 0.0), f));
    vec3 u0 = cross(f, s0);

    float ra = V4.w * 1.05 * uRoll * (fract(P.w * 13.7) > 0.5 ? 1.0 : -1.0);
    vec3 s = s0 * cos(ra) + u0 * sin(ra);
    vec3 u = u0 * cos(ra) - s0 * sin(ra);
    vFr = V4.w;

    float sz = uSize * (0.75 + 0.5 * P.w) * uVis;
    vec3 lp = position * sz;

    float tail = clamp(-position.z / 0.5, 0.0, 1.0);
    float amp = mix(0.10, 0.20, smoothstep(1.5, 6.0, Hd.w)) * uTail;
    lp.x += sin(uTime * (9.0 + 2.0 * P.w) + P.w * 50.0 + position.z * 2.5) * tail * amp * sz;

    vec3 wp = P.xyz + s * lp.x + u * lp.y + f * lp.z;
    vN = s * normal.x + u * normal.y + f * normal.z;
    vY = position.y / 0.17;
    vR = P.w;
    vec3 rc = P.xyz - uCenter;
    vAO = smoothstep(0.4, 3.9, length(rc.xz)) * 0.7 + smoothstep(-2.6, 2.6, rc.y) * 0.3;

    vec4 w = modelMatrix * vec4(wp, 1.0);
    vW = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;

    vec3 fv = mat3(viewMatrix) * (mat3(modelMatrix) * f);
    float lpx = 1.02 * sz * length(fv.xy) * projectionMatrix[1][1] * 0.5 * uResY / max(gl_Position.w, 1e-3);
    vSub = 0.6 * (1.0 - smoothstep(2.0, 5.0, lpx));
  }
`;

const FISH_RENDER_FRAG = /* glsl */ `
  uniform vec3 uLight, uFogColor;
  uniform float uFogDensity, uScale, uFogK, uGlint, uTeal, uContrast;
  varying vec3 vN, vW;
  varying float vY, vR, vAO, vFr, vSub;

  void main() {
    vec3 V = normalize(cameraPosition - vW);
    vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0);
    float dif = 0.5 + 0.5 * dot(n, uLight);
    vec3 base = mix(vec3(0.42, 0.5, 0.6), vec3(0.78, 0.84, 0.9), smoothstep(0.3, -0.6, vY));
    float glint = pow(max(dot(reflect(-uLight, n), V), 0.0), mix(18.0, 8.0, vFr)) * (1.0 + 1.1 * vFr);
    float ao = mix(0.28, 1.0, vAO);
    vec3 col = base * (0.12 + 0.2 * dif) * ao * (0.85 + 0.3 * vR) + vec3(0.92, 0.97, 1.0) * glint * 1.25 * uGlint * (0.4 + 0.6 * vAO);
    col += vec3(0.37, 0.83, 0.78) * 0.035 * uTeal;
    col += vec3(0.8, 0.9, 0.98) * vFr * 0.07 * ao;
    col = vec3(0.1, 0.125, 0.15) + (col - vec3(0.1, 0.125, 0.15)) * uContrast;
    float d = length(cameraPosition - vW) / uScale * uFogK;
    float fd = uFogDensity * d;
    float fog = 1.0 - exp(-fd * fd);
    col = mix(col, uFogColor, fog);
    gl_FragColor = vec4(mix(col, uFogColor, vSub), 1.0);
  }
`;

function buildSchoolFishGeometry() {
  const verts = [
    [0, 0, 0.5],
    [0, 0.165, 0.05],
    [0, -0.14, 0.07],
    [-0.065, 0.01, 0.06],
    [0.065, 0.01, 0.06],
    [0, 0, -0.29],
    [0, 0, -0.27],
    [0, 0.15, -0.52],
    [0, 0, -0.42],
    [0, -0.13, -0.5],
  ];
  const norms = [
    [0, 0.15, 1],
    [0, 1, 0.1],
    [0, -1, 0.1],
    [-1, 0.1, 0],
    [1, 0.1, 0],
    [0, 0, -1],
    [1, 0, 0],
    [1, 0, 0],
    [1, 0, 0],
    [1, 0, 0],
  ];
  const tris = [
    [0, 1, 4],
    [0, 4, 2],
    [0, 2, 3],
    [0, 3, 1],
    [5, 4, 1],
    [5, 2, 4],
    [5, 3, 2],
    [5, 1, 3],
    [6, 7, 8],
    [6, 8, 9],
  ];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const idx = [];
  for (const t of tris) {
    const [a, b, c] = t.map((k) => verts[k]);
    const n = cross(sub(b, a), sub(c, a));
    const centroid = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const ref = t[0] >= 6 ? [1, 0, 0] : sub(centroid, [0, 0.01, centroid[2]]);
    idx.push(...(dot(n, ref) >= 0 ? t : [t[0], t[2], t[1]]));
  }
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts.flat(), 3));
  geo.setAttribute(
    'normal',
    new THREE.Float32BufferAttribute(
      norms.flatMap((v) => {
        const len = Math.hypot(...v);
        return v.map((x) => x / len);
      }),
      3
    )
  );
  geo.setIndex(idx);
  return geo;
}

export function createFishSchool({ scene, renderer, sizes, caps }) {
  const portrait = caps.isMobile;
  const reduced = caps.reducedMotion;
  const ceiling = caps.ceiling ?? caps.tier;
  const bucket = portrait || ceiling === 'low' ? 'low' : ceiling === 'mid' ? 'mid' : 'high';
  const grid = GRID_BY_CEILING[bucket];
  const N = grid * grid;
  const center = portrait ? CENTER_MOBILE : CENTER_DESKTOP;

  const params = {
    scale: 2.29,
    mScale: 1.5,
    mNdcY: 0.15,
    mDepth: 46,
    handForce: 20,
    distance: 1.135,
    fog: 1.35,
    glint: 0.7,
    teal: 1.5,
    contrast: 1,
    size: 0.3,
    tail: 1,
    turn: 8,
  };

  const group = new THREE.Group();
  scene.add(group);

  let gpu = null;
  let posVar = null;
  let velVar = null;
  let simUniforms = null;
  let headUniforms = null;
  let halfFloat = false;
  let origin = new THREE.Vector3();

  function initSimulation(forceHalf = false) {
    if (!renderer) return false;
    try {
      const comp = new GPUComputationRenderer(grid * 2, grid, renderer);
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
      const hasFloat =
        !!renderer.capabilities?.isWebGL2 && !!renderer.extensions?.has?.('EXT_color_buffer_float');
      halfFloat = forceHalf || (isIOS && !hasFloat);
      if (halfFloat) comp.setDataType(THREE.HalfFloatType);

      origin = halfFloat && portrait ? center.clone() : new THREE.Vector3();

      const posTex = comp.createTexture();
      const velTex = comp.createTexture();
      const pData = posTex.image.data;
      const vData = velTex.image.data;

      for (let i = 0; i < N; i++) {
        const ang = Math.random() * Math.PI * 2;
        const rad = 0.8 + 3.3 * Math.sqrt(Math.random());
        const yOff = (Math.random() - 0.5) * 3.6;
        const pSlot = Math.floor(i / grid) * grid * 2 + (i % grid);
        const hSlot = pSlot + grid;

        pData[pSlot * 4] = center.x + Math.cos(ang) * rad - origin.x;
        pData[pSlot * 4 + 1] = center.y + yOff - origin.y;
        pData[pSlot * 4 + 2] = center.z + Math.sin(ang) * rad - origin.z;
        pData[pSlot * 4 + 3] = Math.random();

        vData[pSlot * 4] = -Math.sin(ang) * 2;
        vData[pSlot * 4 + 1] = 0;
        vData[pSlot * 4 + 2] = Math.cos(ang) * 2;
        vData[pSlot * 4 + 3] = 0;

        pData[hSlot * 4] = -Math.sin(ang);
        pData[hSlot * 4 + 1] = 0;
        pData[hSlot * 4 + 2] = Math.cos(ang);
        pData[hSlot * 4 + 3] = 2;
      }

      posVar = comp.addVariable('texturePosition', POS_SHADER, posTex);
      velVar = comp.addVariable('textureVelocity', VEL_SHADER, velTex);
      comp.setVariableDependencies(posVar, [posVar, velVar]);
      comp.setVariableDependencies(velVar, [posVar, velVar]);

      simUniforms = {
        uDt: { value: 0.016 },
        uTime: { value: 0 },
        uMill: { value: reduced ? 1 : 2 },
        uFlow: { value: reduced ? 0.5 : 1 },
        uCenter: { value: center },
        uOrigin: { value: origin },
        uSpine: { value: [new THREE.Vector3(99, 99, 99), new THREE.Vector3(99, 99, 99), new THREE.Vector3(99, 99, 99)] },
        uFishVel: { value: new THREE.Vector3() },
        uFishR: { value: 1.7 },
        uFishF: { value: 26 },
        uVP: { value: new THREE.Matrix4() },
        uAspect: { value: 1 },
        uCamR: { value: new THREE.Vector3(1, 0, 0) },
        uCamU: { value: new THREE.Vector3(0, 1, 0) },
        uH0: { value: new THREE.Vector2() },
        uH1: { value: new THREE.Vector2() },
        uHv: { value: new THREE.Vector2() },
        uThreat: { value: 0 },
        uHandF: { value: params.handForce },
        uWave: { value: [0, 1, 2, 3].map(() => new THREE.Vector4(0, 0, -99, 0)) },
      };

      Object.assign(velVar.material.uniforms, simUniforms);
      headUniforms = { uTurn: { value: params.turn } };
      posVar.material.uniforms.uDt = simUniforms.uDt;
      posVar.material.uniforms.uTurn = headUniforms.uTurn;

      const err = comp.init();
      if (err) return false;

      if (isIOS && !halfFloat) {
        const prev = renderer.getRenderTarget();
        const gl = renderer.getContext();
        renderer.setRenderTarget(comp.getCurrentRenderTarget(posVar));
        const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        renderer.setRenderTarget(prev);
        if (!ok) {
          comp.dispose();
          return initSimulation(true);
        }
      }
      gpu = comp;
      return true;
    } catch {
      return false;
    }
  }

  const ok = initSimulation();
  if (!ok) {
    return { ok: false, update() {}, dispose() { scene.remove(group); } };
  }

  // Fish mesh
  const geo = buildSchoolFishGeometry();
  const refs = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) {
    refs[i * 2] = ((i % grid) + 0.5) / (grid * 2);
    refs[i * 2 + 1] = (Math.floor(i / grid) + 0.5) / grid;
  }
  geo.setAttribute('aRef', new THREE.InstancedBufferAttribute(refs, 2));
  geo.instanceCount = Math.min(N, COUNT_BY_TIER[caps.tier] || N);

  const renderMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    fog: false,
    vertexShader: FISH_RENDER_VERT,
    fragmentShader: FISH_RENDER_FRAG,
    uniforms: {
      tPos: { value: null },
      tVel: { value: null },
      uTime: { value: 0 },
      uSize: { value: params.size },
      uCenter: { value: center },
      uOrigin: simUniforms.uOrigin,
      uRoll: { value: reduced ? 0 : 1 },
      uLight: { value: new THREE.Vector3(-0.35, 0.9, 0.25).normalize() },
      uFogColor: { value: new THREE.Color(0x040810) },
      uFogDensity: { value: 0.035 },
      uScale: { value: 1 },
      uVis: { value: 1 },
      uFogK: { value: params.fog },
      uTail: { value: params.tail },
      uResY: { value: 1000 },
      uGlint: { value: params.glint },
      uTeal: { value: params.teal },
      uContrast: { value: params.contrast },
    },
  });

  const mesh = new THREE.Mesh(geo, renderMat);
  mesh.frustumCulled = false;
  mesh.visible = false;
  const tmpSize = new THREE.Vector2();
  mesh.onBeforeRender = (r) => {
    const rt = r.getRenderTarget();
    renderMat.uniforms.uResY.value = rt ? rt.height : r.getDrawingBufferSize(tmpSize).y;
  };
  group.add(mesh);

  // Bioluminescent sparks spawned when cursor sweeps fast through the vortex
  const sparkGeo = new THREE.BufferGeometry();
  const spPos = new Float32Array(SPARK_CAP * 3);
  const spA = new Float32Array(SPARK_CAP);
  const spS = new Float32Array(SPARK_CAP);
  for (let i = 0; i < SPARK_CAP; i++) spS[i] = 0.6 + Math.random() * 0.8;
  const spPosAttr = new THREE.BufferAttribute(spPos, 3).setUsage(THREE.DynamicDrawUsage);
  const spAAttr = new THREE.BufferAttribute(spA, 1).setUsage(THREE.DynamicDrawUsage);
  sparkGeo.setAttribute('position', spPosAttr);
  sparkGeo.setAttribute('aA', spAAttr);
  sparkGeo.setAttribute('aS', new THREE.BufferAttribute(spS, 1));
  sparkGeo.setDrawRange(0, 0);

  const sparkMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uPR: { value: sizes.pointRatio ?? sizes.pixelRatio },
      uScale: { value: 1 },
    },
    vertexShader: /* glsl */ `
      attribute float aA, aS;
      uniform float uPR, uScale;
      varying float vA;
      void main() {
        vA = aA;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = clamp(aS * uPR * 48.0 * uScale / (-mv.z), 1.5, 9.0 * uPR);
      }
    `,
    fragmentShader: /* glsl */ `
      varying float vA;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        float a = (smoothstep(1.0, 0.0, r) * 0.6 + smoothstep(0.35, 0.0, r) * 0.8) * vA;
        gl_FragColor = vec4(vec3(0.42, 0.95, 0.86), a);
      }
    `,
  });
  setVolumetricBlend(sparkMat);
  const sparksMesh = new THREE.Points(sparkGeo, sparkMat);
  sparksMesh.frustumCulled = false;
  sparksMesh.layers.set(LAYERS.VOLUMETRIC);
  scene.add(sparksMesh);

  const sparks = Array.from({ length: SPARK_CAP }, () => ({
    alive: false,
    age: 0,
    life: 1,
    p: new THREE.Vector3(),
    v: new THREE.Vector3(),
  }));

  let s = 1;
  let gs = 1;
  let fogK = 1;
  let clock = 0;
  let vis = 0;
  let active = false;

  const anchor = new THREE.Vector3();
  const base = new THREE.Vector3();
  const danchor = new THREE.Vector3();
  const camPos = new THREE.Vector3();
  const camLook = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const head = new THREE.Vector3();
  const mid = new THREE.Vector3();
  const tail = new THREE.Vector3();
  const tmpV = new THREE.Vector3();
  const tmpW = new THREE.Vector3();
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const vpMat = new THREE.Matrix4();
  const diveInfo = {};
  const ballScreen = { x: 0, y: 0, r: 0 };

  const hand = { has: false, lastWave: -10, lastFishWave: -10, waveI: 0, wx: 99, wy: 99, spark: 0 };

  function emitWave(x, y, strength) {
    simUniforms.uWave.value[hand.waveI].set(x, y, clock, strength);
    hand.waveI = (hand.waveI + 1) % 4;
  }

  function spawnSpark(x, y, z, spread) {
    for (let i = 0; i < SPARK_CAP; i++) {
      const sp = sparks[i];
      if (!sp.alive) {
        sp.alive = true;
        sp.age = 0;
        sp.life = 0.7 + Math.random() * 0.9;
        sp.p.set(
          x + (Math.random() - 0.5) * spread,
          y + (Math.random() - 0.5) * spread,
          z + (Math.random() - 0.5) * spread
        );
        sp.v
          .set((Math.random() - 0.5) * 0.25, 0.05 + Math.random() * 0.15, (Math.random() - 0.5) * 0.25)
          .multiplyScalar(s);
        return;
      }
    }
  }

  function stepSparks(dt) {
    let count = 0;
    for (let i = 0; i < SPARK_CAP; i++) {
      const sp = sparks[i];
      if (!sp.alive) continue;
      sp.age += dt;
      if (sp.age > sp.life) {
        sp.alive = false;
        continue;
      }
      sp.p.addScaledVector(sp.v, dt);
      const frac = sp.age / sp.life;
      spPos[count * 3] = sp.p.x;
      spPos[count * 3 + 1] = sp.p.y;
      spPos[count * 3 + 2] = sp.p.z;
      spA[count] = Math.min(1, sp.age / 0.08) * Math.pow(1 - frac, 1.6);
      count++;
    }
    sparkGeo.setDrawRange(0, count);
    if (count > 0) {
      spPosAttr.needsUpdate = true;
      spAAttr.needsUpdate = true;
    }
    sparksMesh.visible = count > 0;
  }

  function place(cameraRig) {
    if (!cameraRig?.getClosingPose?.(camPos, camLook)) return false;
    if (!portrait) {
      s = params.scale;
      base.copy(camPos).addScaledVector(SCHOOL_POS_ANCHOR, -s);
      anchor.copy(center).multiplyScalar(s).add(base);
    } else {
      s = params.mScale;
      fwd.copy(camLook).sub(camPos).normalize();
      right.crossVectors(fwd, up.set(0, 1, 0)).normalize();
      up.crossVectors(right, fwd).normalize();
      const halfFov = Math.tan(THREE.MathUtils.degToRad(cameraRig.instance.fov / 2));
      anchor
        .copy(camPos)
        .addScaledVector(fwd, params.mDepth)
        .addScaledVector(up, params.mNdcY * halfFov * params.mDepth);
      base.copy(anchor).addScaledVector(center, -s);
    }
    gs = s * params.distance;
    group.position.copy(base).sub(camPos).multiplyScalar(params.distance).add(camPos);
    danchor.copy(anchor).sub(camPos).multiplyScalar(params.distance).add(camPos);
    group.scale.setScalar(gs);
    group.updateMatrixWorld(true);

    fogK = 1;
    if (portrait) {
      const asp = cameraRig.instance.aspect;
      const distFactor = 17 * (asp < 1 ? 1 + (1 - asp) * 0.9 : 1) + 0.5;
      fogK = distFactor / (camPos.distanceTo(anchor) / s);
    }
    renderMat.uniforms.uScale.value = gs;
    renderMat.uniforms.uFogK.value = fogK * params.fog;
    return true;
  }

  return {
    ok: true,
    portrait,
    center,
    group,
    get s() {
      return s;
    },
    get anchor() {
      return anchor;
    },
    get _camPos() {
      return camPos;
    },
    toWorld(localVec, out) {
      return out.copy(localVec).multiplyScalar(s).add(base);
    },
    update({ delta, cameraRig, scroll, fish }) {
      sparkMat.uniforms.uPR.value = sizes.pointRatio ?? sizes.pixelRatio;
      const cam = cameraRig?.instance;
      if (!cam) return;

      const dt = Math.min(delta / 1000, 1 / 30);
      const prog = cameraRig.getProgress();
      const dive = cameraRig.getDiveInfo(diveInfo);
      if (!dive) return;

      const footStart = cameraRig.getFooterStartT();
      const midY = (dive.y0 + dive.y1) * 0.5;
      const wantVis = cam.position.y < midY && prog < footStart + 0.08;
      vis = clamp01(vis + (wantVis ? dt / 0.6 : -dt / 0.4));
      const alive = wantVis || vis > 0;
      mesh.visible = alive;
      if (!alive) {
        active = false;
        stepSparks(dt);
        return;
      }

      if (!active) {
        place(cameraRig);
        active = true;
      }
      clock += dt;

      // Pass goldfish spine repulsion into vortex shader
      if (fish?.group?.visible && fish.getSpine) {
        fish.getSpine(head, mid, tail);
        simUniforms.uSpine.value[0].copy(head).sub(group.position).divideScalar(gs);
        simUniforms.uSpine.value[1].copy(mid).sub(group.position).divideScalar(gs);
        simUniforms.uSpine.value[2].copy(tail).sub(group.position).divideScalar(gs);
        simUniforms.uFishVel.value.copy(fish.S.vel).divideScalar(gs);
        const fSpd = fish.S.speed / gs;
        simUniforms.uFishF.value = 22 + fSpd * 6;
        simUniforms.uFishR.value = 1.5 + Math.min(1, fSpd / 6) * 0.8;
      } else {
        simUniforms.uSpine.value.forEach((v) => v.set(99, 99, 99));
        simUniforms.uFishF.value = 0;
      }

      const asp = cam.aspect;
      cam.updateMatrixWorld();
      vpMat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      simUniforms.uVP.value.multiplyMatrices(vpMat, group.matrixWorld);
      simUniforms.uAspect.value = asp;
      simUniforms.uCamR.value.set(1, 0, 0).applyQuaternion(cam.quaternion);
      simUniforms.uCamU.value.set(0, 1, 0).applyQuaternion(cam.quaternion);

      const traveling = Math.abs(cameraRig.vy) > 0.5 || !!scroll?.moving;
      const ptr = fish?.ptr;
      if (ptr?.active && !traveling) {
        const sx = (ptr.x / sizes.width) * 2 - 1;
        const sy = -(ptr.y / sizes.height) * 2 + 1;
        const ax = sx * asp;
        if (!hand.has) {
          simUniforms.uH0.value.set(ax, sy);
          simUniforms.uH1.value.set(ax, sy);
          hand.has = true;
        }
        simUniforms.uH0.value.set(ax, sy);
        simUniforms.uH1.value.lerp(simUniforms.uH0.value, Math.min(1, dt * 6));
        simUniforms.uHv.value.set((ptr.vx * 2) / sizes.height, (-ptr.vy * 2) / sizes.height);
        const ptrSpd = Math.hypot(ptr.vx, ptr.vy);
        const threat = smoothstep(ptrSpd, 80, 1100);
        simUniforms.uThreat.value += (threat - simUniforms.uThreat.value) * Math.min(1, dt * (threat > simUniforms.uThreat.value ? 10 : 2.4));

        tmpV.copy(danchor).project(cam);
        ballScreen.x = tmpV.x * asp;
        ballScreen.y = tmpV.y;
        const camDist = cam.position.distanceTo(danchor) / gs;
        ballScreen.r = 4.4 / (camDist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)));

        if (
          !reduced &&
          simUniforms.uThreat.value > 0.42 &&
          Math.hypot(ax - ballScreen.x, sy - ballScreen.y) < ballScreen.r &&
          clock - hand.lastWave > 0.65 &&
          Math.hypot(ax - hand.wx, sy - hand.wy) > 0.18
        ) {
          emitWave(ax, sy, simUniforms.uThreat.value);
          hand.lastWave = clock;
          hand.wx = ax;
          hand.wy = sy;
        }

        if (!reduced) {
          hand.spark += dt * Math.max(0, ptrSpd - 250) * 0.025;
          if (hand.spark > 1) {
            ndc.set(sx, sy);
            ray.setFromCamera(ndc, cam);
            const distToBall = ray.ray.origin.distanceTo(danchor);
            while (hand.spark > 1) {
              hand.spark -= 1;
              ray.ray.at(distToBall + (Math.random() - 0.5) * 3 * gs, tmpW);
              spawnSpark(tmpW.x, tmpW.y, tmpW.z, 0.6 * gs);
            }
          }
        }
      } else {
        hand.has = false;
        hand.spark = 0;
        simUniforms.uThreat.value += (0 - simUniforms.uThreat.value) * Math.min(1, dt * 3);
      }

      if (!reduced && fish?.group?.visible && fish.bl > 0 && fish.S.speed / fish.bl > 1.14 && clock - hand.lastFishWave > 1.2) {
        tmpV.copy(danchor).project(cam);
        const bx = tmpV.x * asp;
        const by = tmpV.y;
        const camDist = cam.position.distanceTo(danchor) / gs;
        const br = 4.4 / (camDist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2)));
        tmpV.copy(fish.S.pos).project(cam);
        const fx = tmpV.x * asp;
        const fy = tmpV.y;
        if (Math.hypot(fx - bx, fy - by) < br * 0.8) {
          emitWave(fx, fy, 0.55);
          hand.lastFishWave = clock;
        }
      }

      simUniforms.uDt.value = dt;
      simUniforms.uTime.value = clock;
      gpu.compute();

      const ru = renderMat.uniforms;
      ru.tPos.value = gpu.getCurrentRenderTarget(posVar).texture;
      ru.tVel.value = gpu.getCurrentRenderTarget(velVar).texture;
      ru.uTime.value = clock;
      ru.uVis.value = smoothstep(vis, 0, 1);
      if (scene.fog) ru.uFogColor.value.copy(scene.fog.color);
      stepSparks(dt);
    },
    dispose() {
      scene.remove(group, sparksMesh);
      geo.dispose();
      renderMat.dispose();
      sparkGeo.dispose();
      sparkMat.dispose();
      gpu?.dispose();
    },
  };
}
