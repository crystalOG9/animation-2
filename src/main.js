import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { UltraHDRLoader } from 'three/addons/loaders/UltraHDRLoader.js';
import gsap from 'gsap';
import { computeDepthMetres, detectCapabilities } from './utils.js';
import { createAtmosphere } from './atmosphere.js';
import { createCaustics } from './caustics.js';
import { createLightField } from './lightField.js';
import { createMarineSnow } from './marineSnow.js';
import { createFrostSnapshotPass, createShowcase } from './crystals.js';
import { createCameraRig, createScrollEngine } from './scrollCamera.js';
import { createFishSchool } from './fishSchool.js';
import { createGoldfish } from './goldfish.js';
import { createWaterline } from './waterline.js';
import { createShootingStars } from './shootingStars.js';
import { createPostProcessing } from './postprocessing.js';

const INTRO_DURATION_MS = 3200;
const INTRO_SPLIT = 0.6;
const INTRO_RADIUS = 22;
const INTRO_HEIGHT = 5;
const INTRO_YAW_DEG = 70;

function easeInOutCubic(u) {
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

function easeOutCubic(u) {
  return 1 - Math.pow(1 - u, 3);
}

async function init() {
  const canvas = document.querySelector('canvas.webgl');
  if (!canvas) return;
  canvas.style.opacity = '0';

  const caps = detectCapabilities();
  const sizes = {
    width: window.innerWidth,
    height: window.innerHeight,
    pixelRatio: window.devicePixelRatio || 1,
    pointRatio: caps.dpr(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1),
  };

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
  });
  renderer.setSize(sizes.width, sizes.height);
  renderer.setPixelRatio(sizes.pointRatio);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();

  await MeshoptDecoder.ready;
  const gltfLoader = new GLTFLoader();
  gltfLoader.setMeshoptDecoder(MeshoptDecoder);

  const uhdrLoader = new UltraHDRLoader().setDataType(THREE.HalfFloatType);
  const fishPath =
    caps.ceiling === 'high' && !caps.isMobile
      ? '/models/pez_goldfish_hi.glb'
      : '/models/pez_goldfish_mid.glb';

  const [envTexture, iceCrystal, iceCrystal2, angelSitting, nike, angelSculpture, fishGltf] =
    await Promise.all([
      uhdrLoader.loadAsync('/textures/env_1k.bin').catch(() => null),
      gltfLoader.loadAsync('/models/ice_block.glb'),
      gltfLoader.loadAsync('/models/ice_block_2.glb'),
      gltfLoader.loadAsync('/models/baby_angel_opt.glb'),
      gltfLoader.loadAsync('/models/nike.glb'),
      gltfLoader.loadAsync('/models/angel_sculpture_opt.glb'),
      gltfLoader.loadAsync(fishPath),
    ]);

  const atmosphere = createAtmosphere({ scene, renderer, caps, sizes, envTexture });
  const caustics = createCaustics({ renderer, caps });
  const lightField = createLightField({ scene, renderer, caps, sizes });
  const marineSnow = createMarineSnow({ scene, caps, sizes });
  const waterline = createWaterline({ sizes, caps });

  const frostSnapshot = caps.iceMode === 'frost2' ? createFrostSnapshotPass({ scene, caps }) : null;
  const showcase = createShowcase({
    scene,
    assets: { iceCrystal, iceCrystal2, angelSitting, nike, angelSculpture },
    caps,
    snapshotPass: frostSnapshot,
  });

  const cameraRig = createCameraRig({ scene, canvas, sizes, caps });
  cameraRig.buildStops(showcase);

  const scroll = createScrollEngine({ sizes, caps, cameraRig, showcase });
  const school = createFishSchool({ scene, renderer, sizes, caps });
  const fish = createGoldfish({ scene, sizes, caps, caustics, showcase, fishGltf });
  const shootingStars = createShootingStars({ scene, caps });
  const postprocessing = createPostProcessing({
    renderer,
    scene,
    cameraRig,
    sizes,
    caps,
    frostSnapshot,
  });
  postprocessing.setShowcase(showcase);
  postprocessing.setFishModel(fish.model);

  caustics.update({ elapsed: 0, progress: 0, atmosphere, showcase });

  // Intro 3D orbital camera sweep into crystal Block 01
  const target0 = showcase.lookTargets[0]?.position?.clone() || new THREE.Vector3();
  const startPos = cameraRig.getStartPosition(new THREE.Vector3());
  const aEnd = Math.atan2(startPos.x - target0.x, startPos.z - target0.z);
  const aStart = aEnd + THREE.MathUtils.degToRad(INTRO_YAW_DEG);
  const splitPos = new THREE.Vector3(
    target0.x + Math.sin(aEnd) * INTRO_RADIUS,
    target0.y + INTRO_HEIGHT,
    target0.z + Math.cos(aEnd) * INTRO_RADIUS
  );
  const introScratch = new THREE.Vector3();

  function applyIntroPose(u) {
    if (u < INTRO_SPLIT) {
      const k = easeInOutCubic(Math.max(0, Math.min(1, u / INTRO_SPLIT)));
      const a = aStart + (aEnd - aStart) * k;
      introScratch.set(
        target0.x + Math.sin(a) * INTRO_RADIUS,
        target0.y + INTRO_HEIGHT,
        target0.z + Math.cos(a) * INTRO_RADIUS
      );
    } else {
      const k = easeInOutCubic(Math.max(0, Math.min(1, (u - INTRO_SPLIT) / (1 - INTRO_SPLIT))));
      introScratch.copy(splitPos).lerp(startPos, k);
    }
    cameraRig.introOffset.copy(introScratch).sub(startPos);
    cameraRig.introLift = u <= INTRO_SPLIT ? 0 : easeInOutCubic(Math.min(1, (u - INTRO_SPLIT) / (1 - INTRO_SPLIT)));
  }

  let introPlaying = !caps.reducedMotion;
  if (introPlaying) {
    cameraRig.introActive = true;
    cameraRig.introLift = 0;
    applyIntroPose(0);
    postprocessing.pinch = 1;
    gsap.to(canvas, { opacity: 1, duration: 0.7, ease: 'power2.out' });
  } else {
    cameraRig.introActive = false;
    cameraRig.introLift = 0;
    cameraRig.introOffset.set(0, 0, 0);
    postprocessing.pinch = 0;
    canvas.style.opacity = '1';
    scroll.unlock();
  }

  const startTime = performance.now();
  let lastTime = startTime;
  let rafId = 0;

  const onResize = () => {
    sizes.width = window.innerWidth;
    sizes.height = window.innerHeight;
    sizes.pixelRatio = window.devicePixelRatio || 1;
    const dpr = caps.dpr(sizes.width, sizes.height, sizes.pixelRatio);
    sizes.pointRatio = dpr;
    renderer.setPixelRatio(dpr);
    renderer.setSize(sizes.width, sizes.height);
    cameraRig.resize();
    postprocessing.resize();
  };
  window.addEventListener('resize', onResize, { passive: true });

  const frame = (now) => {
    rafId = requestAnimationFrame(frame);
    const delta = Math.min(now - lastTime, 100);
    lastTime = now;
    const elapsed = now - startTime;

    if (introPlaying) {
      const u = Math.min(1, elapsed / INTRO_DURATION_MS);
      applyIntroPose(u);
      postprocessing.pinch = 1 - easeOutCubic(u);
      if (u >= 1) {
        cameraRig.introOffset.set(0, 0, 0);
        cameraRig.introActive = false;
        cameraRig.introLift = 0;
        postprocessing.pinch = 0;
        introPlaying = false;
        scroll.unlock();
      }
    }

    scroll.update({ now, delta, waterline, fish });
    const progress = scroll.progress;
    cameraRig.update({ delta, elapsed, progress });

    const camProgress = cameraRig.getProgress();
    const depthMetres = computeDepthMetres(camProgress, cameraRig);

    atmosphere.update({ elapsed, progress: camProgress, camera: cameraRig, showcase, waterline });
    lightField.update({ elapsed, delta, progress: camProgress, depthMetres });
    caustics.update({ elapsed, progress: camProgress, atmosphere, showcase });
    waterline.update({ elapsed, progress: camProgress, cameraRig, fish });
    marineSnow.update({
      elapsed,
      delta,
      progress: camProgress,
      depthMetres,
      camera: cameraRig,
      atmosphere,
      lightField,
      waterline,
      volumetricRt: postprocessing.volumetricRt,
    });
    showcase.update({ elapsed, delta, cameraRig });
    fish.update({
      delta,
      elapsed,
      progress: camProgress,
      depthMetres,
      cameraRig,
      scroll,
      atmosphere,
      lightField,
      school,
      waterline,
    });
    school.update({ delta, cameraRig, scroll, fish });
    shootingStars.update({ elapsed, delta, cameraRig, postprocessing });
    postprocessing.update({ delta, progress: camProgress, scroll, waterline });
  };

  rafId = requestAnimationFrame(frame);

  window.addEventListener(
    'beforeunload',
    () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      postprocessing.dispose();
      shootingStars.dispose();
      fish.dispose();
      school.dispose();
      scroll.dispose();
      cameraRig.dispose();
      showcase.dispose();
      frostSnapshot?.dispose();
      waterline.dispose();
      marineSnow.dispose();
      lightField.dispose();
      caustics.dispose();
      atmosphere.dispose();
      renderer.dispose();
    },
    { once: true }
  );
}

init().catch((err) => {
  console.error('Initialization failed:', err);
});
