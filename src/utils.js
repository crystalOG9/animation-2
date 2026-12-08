import * as THREE from 'three';

export const LAYERS = {
  VOLUMETRIC: 7,
  OCCLUDER: 8,
  SNAPSHOT: 9,
};

export const DEPTH_STOPS = {
  block3: 180,
  school: 4000,
  footer: 4800,
};

export const PALETTE = {
  surfaceLight: '#cfe6ff',
  surfaceWater: '#12233a',
  midWater: '#081120',
  abyss: '#04060c',
  bottomSurface: '#071120',
  bottomMid: '#04060c',
  bottomAbyss: '#020408',
  accent: '#5fd4c8',
  iceTint: '#dfeefc',
  iceInner: '#bcd8f0',
  frost: '#eaf3ff',
  fresnel: '#9fd0ff',
  dust: '#b8cde6',
  shootingStar: '#eaf3ff',
};

export const clamp01 = (v) => Math.max(0, Math.min(1, v));
export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(v, e0 = 0, e1 = 1) {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

export function smootherstep(v, e0 = 0, e1 = 1) {
  const t = clamp01((v - e0) / (e1 - e0));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Additive RGB blend with zero alpha write so volumetric shafts and plankton
 * never overwrite mist occlusion alpha in the volumetric render target.
 */
export function setVolumetricBlend(material) {
  material.blending = THREE.CustomBlending;
  material.blendEquation = THREE.AddEquation;
  material.blendSrc = THREE.SrcAlphaFactor;
  material.blendDst = THREE.OneFactor;
  material.blendEquationAlpha = THREE.AddEquation;
  material.blendSrcAlpha = THREE.ZeroFactor;
  material.blendDstAlpha = THREE.OneFactor;
}

const dummyTextures = {};

export function getDummyTexture(kind = 'data') {
  if (dummyTextures[kind]) return dummyTextures[kind];
  const pixel = kind === 'normal' ? [128, 128, 255, 255] : [255, 255, 255, 255];
  const tex = new THREE.DataTexture(new Uint8Array(pixel), 1, 1, THREE.RGBAFormat);
  if (kind === 'srgb') tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  dummyTextures[kind] = tex;
  return tex;
}

const MAP_COLOR_SPACES = {
  map: 'srgb',
  emissiveMap: 'srgb',
  normalMap: 'normal',
  roughnessMap: 'data',
  metalnessMap: 'data',
  aoMap: 'data',
};

export function copyMaterialMaps(target, source) {
  if (!source || !target) return;
  for (const key of Object.keys(MAP_COLOR_SPACES)) {
    if (target[key] && source[key]) target[key] = source[key];
  }
  if (source.color && target.color) target.color.copy(source.color);
  if (source.emissive && target.emissive && target.emissiveMap) target.emissive.copy(source.emissive);
  if (source.normalScale && target.normalScale) target.normalScale.copy(source.normalScale);
  for (const prop of ['roughness', 'metalness', 'aoMapIntensity', 'emissiveIntensity']) {
    if (typeof source[prop] === 'number' && typeof target[prop] === 'number') {
      target[prop] = source[prop];
    }
  }
}

export function createPlaceholderGeometry({ uv = true, tangent = false, extra = {} } = {}) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.001, 0, 0, 0, 0.001, 0], 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  if (uv) geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  if (tangent) geo.setAttribute('tangent', new THREE.Float32BufferAttribute([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 4));
  for (const [name, itemSize] of Object.entries(extra)) {
    geo.setAttribute(name, new THREE.Float32BufferAttribute(new Float32Array(3 * itemSize), itemSize));
  }
  return geo;
}

export function detectCapabilities() {
  const match = (q) => (typeof matchMedia === 'function' ? matchMedia(q).matches : false);
  const isMobile = match('(pointer: coarse)') || match('(max-width: 768px)');
  const reducedMotion = match('(prefers-reduced-motion: reduce)');
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const webkit = /AppleWebKit/.test(ua) && !/(Chrome|Chromium|Edg|OPR)\//.test(ua);

  let gpu = '';
  let frost2Ok = false;
  let isSoftware = false;

  try {
    const c = document.createElement('canvas');
    const gl2 = c.getContext('webgl2');
    const gl = gl2 || c.getContext('webgl') || c.getContext('experimental-webgl');
    if (gl) {
      frost2Ok = !!gl2 && !!(gl2.getExtension('EXT_color_buffer_float') || gl2.getExtension('EXT_color_buffer_half_float'));
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) gpu = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL));
      isSoftware = /swiftshader|llvmpipe|softpipe|software|microsoft basic/i.test(gpu);
    }
  } catch {
    // Ignore probe errors
  }

  const mem = typeof navigator !== 'undefined' ? navigator.deviceMemory || 4 : 4;
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  const ceiling = isSoftware
    ? 'low'
    : isMobile
      ? /apple/i.test(gpu) || (mem >= 4 && cores >= 6)
        ? 'mid'
        : 'low'
      : 'high';
  const tier = !isMobile && ceiling === 'high' ? 'mid' : ceiling;

  const search = typeof location !== 'undefined' ? location.search : '';
  const iceOverride = /[?&]ice=(glass|frost2|fake)\b/.exec(search)?.[1] ?? null;
  const fallbackFrost = frost2Ok ? 'frost2' : 'fake';
  const iceMode = iceOverride ?? (!isMobile && ceiling !== 'low' ? 'glass' : fallbackFrost);

  const tierDpr = isMobile ? (ceiling === 'low' ? 1.25 : 2) : ceiling === 'low' ? 1.5 : 2;
  const pixelBudget = 4_200_000;

  return {
    isMobile,
    reducedMotion,
    webkit,
    gpu,
    isSoftware,
    frost2Ok,
    ceiling,
    tier,
    tierDpr,
    dprCap: tierDpr,
    pixelBudget,
    iceMode,
    useRealTransmission: iceMode === 'glass',
    snapLite: ceiling === 'low',
    dpr(w, h, rawDpr) {
      const budgetCap = Math.sqrt(pixelBudget / Math.max(1, w * h));
      return Math.max(0.5, Math.floor(Math.min(rawDpr || 1, tierDpr, budgetCap) * 100 + 1e-6) / 100);
    },
  };
}

/**
 * Computes virtual underwater depth in metres (0 -> 180 -> 4000 -> 4800).
 */
export function computeDepthMetres(progress, camera) {
  const dive = camera?.getDiveInfo?.();
  if (!dive) return clamp01(progress) * DEPTH_STOPS.footer;
  if (progress <= dive.t0) {
    return DEPTH_STOPS.block3 * clamp01(progress / Math.max(1e-6, dive.t0));
  }
  const pos = dive._tmpPos || (dive._tmpPos = new THREE.Vector3());
  const look = dive._tmpLook || (dive._tmpLook = new THREE.Vector3());
  if (!camera.samplePose(progress, pos, look)) return 0;
  const y = pos.y;
  if (progress <= dive.t1) {
    return (
      DEPTH_STOPS.block3 +
      (DEPTH_STOPS.school - DEPTH_STOPS.block3) * clamp01((dive.y0 - y) / Math.max(1e-6, dive.y0 - dive.y1))
    );
  }
  return (
    DEPTH_STOPS.school +
    (DEPTH_STOPS.footer - DEPTH_STOPS.school) * clamp01((dive.y1 - y) / Math.max(1e-6, dive.y1 - dive.yF))
  );
}
