import * as THREE from 'three';
import { LAYERS, PALETTE, clamp01, lerp, setVolumetricBlend, smoothstep } from './utils.js';

const SUN_WORLD_POS = [-7, 30, -2];
const DENSITY_BY_ZONE = { surface: 0.0145, mid: 0.02, abyss: 0.01 };

const BACKDROP_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const BACKDROP_FRAG = /* glsl */ `
  uniform vec3 uBgTop;
  uniform vec3 uBgBottom;
  uniform vec3 uBgSunDir;
  uniform vec3 uBgSunColor;
  uniform float uBgSunGain;
  uniform float uBgTime;
  uniform float uBgNoiseAmp;
  varying vec3 vDir;

  float bgHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  float bgNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(bgHash(i), bgHash(i + vec2(1.0, 0.0)), f.x),
      mix(bgHash(i + vec2(0.0, 1.0)), bgHash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  vec3 backdropColor(vec3 d) {
    float h = smoothstep(-0.45, 0.55, d.y);
    vec3 col = mix(uBgBottom, uBgTop, h);
    float t = uBgTime * 0.00001;
    float n = 0.65 * bgNoise(d.xz * 2.2 + d.y * 1.4 + t * 13.0)
            + 0.35 * bgNoise(d.xz * 5.3 - d.y * 2.1 - t * 9.0);
    col *= 1.0 + (n - 0.5) * uBgNoiseAmp;
    float sd = max(dot(d, uBgSunDir), 0.0);
    col += uBgSunColor * (pow(sd, 30.0) * 0.5 + pow(sd, 4.0) * 0.10) * uBgSunGain;
    return col;
  }

  void main() {
    vec3 col = backdropColor(normalize(vDir));
    col += (bgHash(gl_FragCoord.xy) - 0.5) * (2.0 / 255.0);
    gl_FragColor = vec4(col, 1.0);
  }
`;

function createFallbackEnvTexture() {
  // Compact 8x4 cool studio equirectangular fallback if UltraHDR isn't supplied
  const w = 8;
  const h = 4;
  const data = new Uint16Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1);
    const val = THREE.DataUtils.toHalfFloat(0.15 + 0.85 * Math.pow(v, 1.6));
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = val;
      data[idx + 1] = THREE.DataUtils.toHalfFloat((0.15 + 0.85 * Math.pow(v, 1.6)) * 1.08);
      data[idx + 2] = THREE.DataUtils.toHalfFloat((0.15 + 0.85 * Math.pow(v, 1.6)) * 1.2);
      data[idx + 3] = 15360;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

function makeCoolEnvironment(renderer, rawEquirect) {
  const src = rawEquirect || createFallbackEnvTexture();
  const w = src.image?.width || 512;
  const h = src.image?.height || 256;
  const rt = new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    stencilBuffer: false,
  });
  rt.texture.mapping = THREE.EquirectangularReflectionMapping;

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      tEq: { value: src },
      uDesat: { value: 0.45 },
      uTint: { value: new THREE.Vector3(0.88, 0.97, 1.1) },
    },
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: `
      uniform sampler2D tEq;
      uniform float uDesat;
      uniform vec3 uTint;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(tEq, vUv).rgb;
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        gl_FragColor = vec4(mix(c, vec3(l), uDesat) * uTint, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(quadGeo, mat);
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const prevRt = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.render(quad, ortho);
  renderer.setRenderTarget(prevRt);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envMap = pmrem.fromEquirectangular(rt.texture).texture;

  if (rawEquirect) rawEquirect.dispose();
  else src.dispose();
  rt.dispose();
  quadGeo.dispose();
  mat.dispose();
  pmrem.dispose();

  return envMap;
}

function makeRadialSpriteTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.2, 'rgba(255,255,255,0.5)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.13)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createAtmosphere({ scene, renderer, caps, sizes, envTexture }) {
  const motion = caps.reducedMotion ? 0 : 1;

  // Cooled PMREM environment and lighting
  const environmentMap = makeCoolEnvironment(renderer, envTexture);
  scene.environment = environmentMap;

  const hemiLight = new THREE.HemisphereLight('#cfe6ff', '#0a1626', 0.3);
  scene.add(hemiLight);

  const directionalLight = new THREE.DirectionalLight('#ffffff', 1.2);
  directionalLight.position.set(3, 5, 4);
  scene.add(directionalLight);

  // Depth-interpolated fog & spherical water backdrop
  const fog = new THREE.FogExp2(PALETTE.surfaceWater, DENSITY_BY_ZONE.surface);
  scene.fog = fog;
  scene.background = new THREE.Color(PALETTE.abyss);

  const cTopSurface = new THREE.Color(PALETTE.surfaceWater);
  const cTopMid = new THREE.Color(PALETTE.midWater);
  const cTopAbyss = new THREE.Color(PALETTE.abyss);
  const cBotSurface = new THREE.Color(PALETTE.bottomSurface);
  const cBotMid = new THREE.Color(PALETTE.bottomMid);
  const cBotAbyss = new THREE.Color(PALETTE.bottomAbyss);

  const topColor = new THREE.Color();
  const botColor = new THREE.Color();
  const scratchColor = new THREE.Color();
  const sunWorld = new THREE.Vector3(...SUN_WORLD_POS);
  const sunDir = new THREE.Vector3(0, 1, 0);

  const keyBaseColor = new THREE.Color('#ffffff');
  const keyMidColor = new THREE.Color(PALETTE.surfaceLight);
  const keyBasePos = new THREE.Vector3(3, 5, 4);
  const keyMidPos = new THREE.Vector3(0.5, 26, -38);

  const bgMaterial = new THREE.ShaderMaterial({
    vertexShader: BACKDROP_VERT,
    fragmentShader: BACKDROP_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uBgTop: { value: topColor },
      uBgBottom: { value: botColor },
      uBgSunDir: { value: sunDir },
      uBgSunColor: { value: new THREE.Color(PALETTE.surfaceLight) },
      uBgSunGain: { value: 0 },
      uBgTime: { value: 0 },
      uBgNoiseAmp: { value: 0.08 },
    },
  });

  const bgMesh = new THREE.Mesh(new THREE.SphereGeometry(150, 32, 24), bgMaterial);
  bgMesh.frustumCulled = false;
  bgMesh.renderOrder = -2;
  bgMesh.layers.enable(LAYERS.SNAPSHOT);
  scene.add(bgMesh);

  // Soft volumetric light pockets behind showcase blocks 2 and 3
  const pocketTex = makeRadialSpriteTexture();
  const pocketDefs = [
    { pos: [-8.5, 2.5, -41], scale: 13, tint: '#cfe6ff' },
    { pos: [7, 4, -83], scale: 15, tint: '#9fb3c8' },
  ];
  const pockets = [];
  pocketDefs.forEach((def, idx) => {
    const addSprite = (scale, baseOpacity) => {
      const mat = new THREE.SpriteMaterial({
        map: pocketTex,
        color: def.tint,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        transparent: true,
        opacity: 0,
        fog: false,
      });
      setVolumetricBlend(mat);
      const sprite = new THREE.Sprite(mat);
      sprite.position.set(...def.pos);
      sprite.scale.setScalar(scale);
      sprite.renderOrder = -1;
      sprite.frustumCulled = false;
      sprite.layers.set(LAYERS.VOLUMETRIC);
      sprite.userData = {
        base: new THREE.Vector3(...def.pos),
        phase: idx * 2.1 + scale * 0.13,
        opacity: baseOpacity,
        blockIndex: idx + 1,
        scrollCenter: -1,
        live: 0,
      };
      scene.add(sprite);
      return sprite;
    };
    pockets.push(addSprite(def.scale, 0.5), addSprite(def.scale * 2.8, 0.13));
  });

  // Bioluminescent plankton drifting in the abyss
  const planktonCount = (caps.ceiling ?? caps.tier) === 'low' ? 140 : 260;
  const pPos = new Float32Array(planktonCount * 3);
  const pPhase = new Float32Array(planktonCount);
  const pScale = new Float32Array(planktonCount);
  for (let i = 0; i < planktonCount; i++) {
    pPos[i * 3] = lerp(-22, 26, Math.random());
    pPos[i * 3 + 1] = lerp(-135, -68, Math.random());
    pPos[i * 3 + 2] = lerp(-160, -96, Math.random());
    pPhase[i] = Math.random() * Math.PI * 2;
    pScale[i] = 0.5 + Math.random();
  }
  const planktonGeo = new THREE.BufferGeometry();
  planktonGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  planktonGeo.setAttribute('aPhase', new THREE.BufferAttribute(pPhase, 1));
  planktonGeo.setAttribute('aScale', new THREE.BufferAttribute(pScale, 1));

  const planktonMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
      uColor: { value: new THREE.Color(PALETTE.accent).lerp(new THREE.Color('#ffffff'), 0.35) },
      uPixelRatio: { value: sizes.pointRatio ?? sizes.pixelRatio },
      uMotion: { value: motion },
      uSwirl: { value: 1 },
    },
    vertexShader: /* glsl */ `
      uniform float uTime, uPixelRatio, uMotion, uSwirl;
      attribute float aPhase, aScale;
      varying float vPulse, vSizeFade;
      void main() {
        vec3 p = position;
        float t = uTime * 0.001 * uMotion;
        p.x += sin(t * 0.22 + aPhase) * 0.8 * uMotion * uSwirl;
        p.y += sin(t * 0.17 + aPhase * 1.9) * 0.6 * uMotion * uSwirl;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        float viewZ = max(-mv.z, 0.1);
        float ps = min(5.0 * aScale * uPixelRatio * (18.0 / viewZ), 9.0);
        float floorPx = 1.5 * uPixelRatio;
        vSizeFade = clamp(ps / floorPx, 0.0, 1.0);
        vSizeFade *= vSizeFade;
        gl_PointSize = max(ps, floorPx);
        vPulse = 0.45 + 0.55 * (0.5 + 0.5 * sin(t * 1.6 + aPhase * 6.2831));
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying float vPulse, vSizeFade;
      void main() {
        float a = smoothstep(0.5, 0.05, length(gl_PointCoord - 0.5)) * uOpacity * vPulse * vSizeFade;
        if (a < 0.01) discard;
        gl_FragColor = vec4(uColor, a);
      }
    `,
  });
  setVolumetricBlend(planktonMat);
  const plankton = new THREE.Points(planktonGeo, planktonMat);
  plankton.frustumCulled = false;
  plankton.layers.set(LAYERS.VOLUMETRIC);
  scene.add(plankton);

  let pocketsResolved = false;

  function zoneWeights(t) {
    const surface = 1 - smoothstep(t, 0.2, 0.45);
    const abyss = smoothstep(t, 0.55, 0.8);
    const mid = Math.max(0, 1 - surface - abyss);
    return { surface, mid, abyss };
  }

  return {
    bgMesh,
    pockets,
    plankton,
    directionalLight,
    hemiLight,
    zoneWeights,
    update({ elapsed, progress, camera, showcase, waterline }) {
      const t = clamp01(progress);
      const w = zoneWeights(t);

      topColor
        .copy(cTopSurface)
        .multiplyScalar(w.surface)
        .add(scratchColor.copy(cTopMid).multiplyScalar(w.mid))
        .add(scratchColor.copy(cTopAbyss).multiplyScalar(w.abyss));

      botColor
        .copy(cBotSurface)
        .multiplyScalar(w.surface)
        .add(scratchColor.copy(cBotMid).multiplyScalar(w.mid))
        .add(scratchColor.copy(cBotAbyss).multiplyScalar(w.abyss));

      fog.color.copy(topColor).lerp(botColor, 0.6);
      fog.density =
        DENSITY_BY_ZONE.surface * w.surface +
        DENSITY_BY_ZONE.mid * w.mid +
        DENSITY_BY_ZONE.abyss * w.abyss;

      const cam = camera?.instance;
      if (cam) {
        bgMesh.position.copy(cam.position);
        sunDir.copy(sunWorld).sub(cam.position).normalize();
      }

      bgMaterial.uniforms.uBgTime.value = elapsed * motion;
      bgMaterial.uniforms.uBgSunGain.value = w.surface;

      directionalLight.color.copy(keyBaseColor).lerp(keyMidColor, w.mid);
      directionalLight.intensity = lerp(1.2, 1.05, w.mid);
      directionalLight.position.copy(keyBasePos).lerp(keyMidPos, w.mid);
      hemiLight.intensity = 0.3 + w.mid * 0.55;

      if (!pocketsResolved && showcase?.lookTargets?.length && camera?.getCalmScale) {
        const calm = camera.getCalmScale();
        if (calm < 1) {
          for (const p of pockets) {
            const lt = showcase.lookTargets[p.userData.blockIndex];
            if (lt) p.userData.scrollCenter = lt.t * calm - 0.03;
          }
          pocketsResolved = true;
        }
      }

      const camPos = cam?.position;
      for (const p of pockets) {
        const u = p.userData;
        let g = 0;
        if (u.scrollCenter >= 0) {
          const d = Math.max(0, 1 - Math.abs(t - u.scrollCenter) / 0.22);
          const s = d * d * (3 - 2 * d);
          g = s * s * s * smoothstep(s * s * s, 0, 0.15);
        }
        const distFade = camPos ? 1 - smoothstep(camPos.distanceTo(u.base), 20, 46) : 1;
        const pulse = 1 + 0.16 * Math.sin(elapsed * 0.00035 + u.phase) * motion;
        p.material.opacity = 0.065 * u.opacity * g * distFade * pulse;
        p.visible = p.material.opacity >= 0.002;
        u.live = g * distFade;
        if (motion) {
          p.position.set(
            u.base.x + Math.sin(elapsed * 0.00009 + u.phase) * 1.2,
            u.base.y + Math.sin(elapsed * 0.00007 + u.phase * 1.9) * 0.9,
            u.base.z
          );
        }
      }

      planktonMat.uniforms.uTime.value = elapsed;
      planktonMat.uniforms.uOpacity.value = 0.5 * w.abyss;
      planktonMat.uniforms.uPixelRatio.value = sizes.pointRatio ?? sizes.pixelRatio;
      planktonMat.uniforms.uSwirl.value = 1 + (waterline ? waterline.crossEnvelope(t) : 0);
    },
    dispose() {
      scene.fog = null;
      scene.environment = null;
      environmentMap.dispose();
      hemiLight.dispose();
      directionalLight.dispose();
      scene.remove(bgMesh, plankton);
      bgMesh.geometry.dispose();
      bgMaterial.dispose();
      planktonGeo.dispose();
      planktonMat.dispose();
      pocketTex.dispose();
      for (const p of pockets) {
        scene.remove(p);
        p.material.dispose();
      }
    },
  };
}
