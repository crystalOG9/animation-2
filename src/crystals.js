import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { LAYERS, PALETTE, clamp01, createPlaceholderGeometry, getDummyTexture } from './utils.js';

const FROST2_BICUBIC_GLSL = /* glsl */ `
float f2w0(float a) { return (1.0 / 6.0) * (a * (a * (-a + 3.0) - 3.0) + 1.0); }
float f2w1(float a) { return (1.0 / 6.0) * (a * a * (3.0 * a - 6.0) + 4.0); }
float f2w2(float a) { return (1.0 / 6.0) * (a * (a * (-3.0 * a + 3.0) + 3.0) + 1.0); }
float f2w3(float a) { return (1.0 / 6.0) * (a * a * a); }
vec4 f2Cubic(sampler2D t, vec2 uv, float lod) {
  vec2 sz = vec2(textureSize(t, int(lod)));
  vec2 px = 1.0 / sz;
  uv = uv * sz + 0.5;
  vec2 i = floor(uv), f = fract(uv);
  vec2 g0 = vec2(f2w0(f.x) + f2w1(f.x), f2w0(f.y) + f2w1(f.y));
  vec2 g1 = vec2(f2w2(f.x) + f2w3(f.x), f2w2(f.y) + f2w3(f.y));
  vec2 h0 = vec2(-1.0 + f2w1(f.x) / g0.x, -1.0 + f2w1(f.y) / g0.y);
  vec2 h1 = vec2(1.0 + f2w3(f.x) / g1.x, 1.0 + f2w3(f.y) / g1.y);
  return g0.y * (g0.x * textureLod(t, (vec2(i.x + h0.x, i.y + h0.y) - 0.5) * px, lod) + g1.x * textureLod(t, (vec2(i.x + h1.x, i.y + h0.y) - 0.5) * px, lod)) +
         g1.y * (g0.x * textureLod(t, (vec2(i.x + h0.x, i.y + h1.y) - 0.5) * px, lod) + g1.x * textureLod(t, (vec2(i.x + h1.x, i.y + h1.y) - 0.5) * px, lod));
}
vec3 f2Snap(sampler2D t, vec2 uv, float lod) {
  return mix(f2Cubic(t, uv, floor(lod)), f2Cubic(t, uv, ceil(lod)), fract(lod)).rgb;
}
`;

const DEFAULT_SIZE = 3.6;
const FIGURE_RATIO = 0.7;
const SPIN_BASE = { x: 0.05, y: 0.07, z: 0.03 };
const FLOAT_AMP = { x: 0.22, y: 0.2, z: 0.15 };

export const BLOCK_CONFIGS = [
  {
    name: 'Block 01',
    model: 'angelSitting',
    ice: 'iceCrystal',
    crystalSize: 3.6,
    t: 0,
    position: new THREE.Vector3(0, 0, 0),
    scale: 1,
    rotationSpeed: 0.06,
  },
  {
    name: 'Block 02',
    model: 'nike',
    ice: 'iceCrystal2',
    statue: { maps: 'map,normalMap,roughnessMap,metalnessMap,aoMap', doubleSided: true, tangents: true },
    crystalSize: 6,
    t: 0.5,
    position: new THREE.Vector3(-6, -2, -44),
    scale: 1,
    rotationSpeed: -0.05,
  },
  {
    name: 'Block 03',
    model: 'angelSculpture',
    ice: 'iceCrystal',
    statue: { unlit: true },
    crystalSize: 4.5,
    t: 1,
    position: new THREE.Vector3(5, 1.5, -86),
    scale: 1,
    rotationSpeed: 0.07,
  },
];

export function createFrostSnapshotPass({ scene, caps }) {
  const target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });
  const size = new THREE.Vector2(1, 1);
  const blocks = [];
  const div = caps.snapLite ? 4 : 2;
  const minEvery = caps.snapLite ? 2 : 1;
  let every = minEvery;
  let frame = 0;
  let fresh = false;
  let tagged = false;

  const projScreen = new THREE.Matrix4();
  const frustum = new THREE.Frustum();
  const sphere = new THREE.Sphere();

  function needSnapshot(camera) {
    let computed = false;
    for (const b of blocks) {
      if (!b.group?.visible || !b.iceMesh?.visible) continue;
      if (!computed) {
        projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        frustum.setFromProjectionMatrix(projScreen);
        computed = true;
      }
      const s = b.crystalSize;
      sphere.center.setFromMatrixPosition(b.group.matrixWorld);
      sphere.radius = 0.5 * Math.hypot(s?.x || 3, s?.y || 3, s?.z || 3) * (b.config.scale || 1);
      if (frustum.intersectsSphere(sphere)) return true;
    }
    return false;
  }

  return {
    texture: target.texture,
    size,
    add(block) {
      blocks.push(block);
    },
    setSize(w, h) {
      const sw = Math.max(1, Math.floor(w / div));
      const sh = Math.max(1, Math.floor(h / div));
      size.set(sw, sh);
      target.setSize(sw, sh);
      fresh = false;
    },
    render(renderer, camera, fishModel) {
      if (!blocks.length) return;
      camera.updateMatrixWorld();
      if (!needSnapshot(camera)) {
        fresh = false;
        return;
      }
      if (fresh && frame++ % every) return;
      fresh = true;

      if (!tagged) {
        tagged = true;
        scene.traverse((obj) => {
          if (obj.isLight) obj.layers.enable(LAYERS.SNAPSHOT);
        });
      }
      if (fishModel && !fishModel.userData._snapTagged) {
        fishModel.traverse((c) => {
          if (c.isMesh) c.layers.enable(LAYERS.SNAPSHOT);
        });
        fishModel.userData._snapTagged = true;
      }

      const prevMask = camera.layers.mask;
      const prevRt = renderer.getRenderTarget();
      camera.layers.set(LAYERS.SNAPSHOT);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(prevRt);
      camera.layers.mask = prevMask;
    },
    dispose() {
      target.dispose();
    },
  };
}

function makeNormalTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(256, 256);
  for (let i = 0; i < 256 * 256; i++) {
    img.data[i * 4] = 128 + (Math.random() - 0.5) * 110;
    img.data[i * 4 + 1] = 128 + (Math.random() - 0.5) * 110;
    img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

function makePatchTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 14; i++) {
    const x = Math.random() * 256;
    const y = Math.random() * 256;
    const r = 256 * (0.1 + Math.random() * 0.16);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(38,38,38,0.92)');
    g.addColorStop(1, 'rgba(38,38,38,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

function makePlanarUVs(geo) {
  const pos = geo.attributes.position;
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    uvs[i * 2] = (pos.getX(i) * 0.7 + pos.getZ(i) * 0.3) * 0.5;
    uvs[i * 2 + 1] = (pos.getY(i) * 0.7 + pos.getZ(i) * 0.3) * 0.5;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

export class CrystalBlock {
  constructor(cfg, { scene, assets, caps, snapshotPass }) {
    this.config = {
      crystalSize: DEFAULT_SIZE,
      scale: 1,
      padding: 0.18,
      tint: PALETTE.iceTint,
      innerHue: PALETTE.iceInner,
      rotationSpeed: 0.06,
      ...cfg,
    };
    this.scene = scene;
    this.caps = caps;
    this.basePos = this.config.position.clone();
    this.floatSeed = this.basePos.x * 1.3 + this.basePos.y * 2.1 + this.basePos.z * 0.7 + 7;

    const frac = (n) => n - Math.floor(n);
    const dir = this.config.rotationSpeed < 0 ? -1 : 1;
    this.spin = new THREE.Vector3(
      SPIN_BASE.x * (0.8 + 0.4 * frac(this.floatSeed * 0.31)) * dir,
      SPIN_BASE.y * (0.8 + 0.4 * frac(this.floatSeed * 0.53)),
      SPIN_BASE.z * (0.8 + 0.4 * frac(this.floatSeed * 0.91)) * dir
    );
    this.spinScale = 1;
    this.motion = caps.reducedMotion ? 0 : 1;
    this.autoFactor = this.motion;
    this.afHold = null;

    this._dragging = false;
    this._lastInteract = -1e9;
    this._pendingYaw = 0;
    this._pendingPitch = 0;
    this._velYaw = 0;
    this._velPitch = 0;
    this._spinEuler = new THREE.Euler();
    this._spinQ = new THREE.Quaternion();
    this._qYaw = new THREE.Quaternion();
    this._qPitch = new THREE.Quaternion();
    this._qDelta = new THREE.Quaternion();
    this._camRight = new THREE.Vector3();
    this._parallax = new THREE.Vector3();
    this._upAxis = new THREE.Vector3(0, 1, 0);

    this._ownedMaterials = [];
    this._ownedTextures = [];
    this.crystalSize = new THREE.Vector3(this.config.crystalSize, this.config.crystalSize, this.config.crystalSize);

    this.group = new THREE.Group();
    this.group.position.copy(this.config.position);
    this.group.scale.setScalar(this.config.scale);
    scene.add(this.group);

    this.frostNormal = makeNormalTexture();
    this.frostPatch = makePatchTexture();
    this._ownedTextures.push(this.frostNormal, this.frostPatch);

    this._initStatue(assets[this.config.model]);
    this._initIceShell(assets[this.config.ice], snapshotPass);
  }

  _initStatue(gltf) {
    if (!gltf?.scene) return;
    this.object = gltf.scene.clone(true);

    const box = new THREE.Box3().setFromObject(this.object);
    const size = new THREE.Vector3();
    this._objCenter = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(this._objCenter);
    this._objMaxExtent = Math.max(size.x, size.y, size.z) || 1;
    this._objSizeRaw = size.clone();
    this.fitObject(2.2);

    this.object.traverse((child) => {
      if (!child.isMesh) return;
      child.frustumCulled = false;
      child.layers.enable(LAYERS.OCCLUDER);
      child.layers.enable(LAYERS.SNAPSHOT);

      if (child.geometry) {
        if (!child.geometry.attributes.normal) {
          child.geometry.computeVertexNormals();
        }
        const norm = child.geometry.attributes.normal;
        if (norm) {
          let dirty = false;
          for (let i = 0; i < norm.count; i++) {
            const nx = norm.getX(i);
            const ny = norm.getY(i);
            const nz = norm.getZ(i);
            const lenSq = nx * nx + ny * ny + nz * nz;
            if (!Number.isFinite(lenSq) || lenSq < 1e-8) {
              norm.setXYZ(i, 0, 1, 0);
              dirty = true;
            }
          }
          if (dirty) norm.needsUpdate = true;
        }
      }

      const mat = child.material;
      if (mat?.isMeshBasicMaterial) {
        const std = new THREE.MeshStandardMaterial({
          map: mat.map || null,
          color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
          roughness: 0.4,
          metalness: 0,
          emissiveMap: mat.map || null,
          emissive: new THREE.Color(0xffffff),
          emissiveIntensity: 0.9,
          side: mat.side ?? THREE.FrontSide,
        });
        std.envMapIntensity = 4;
        child.material = std;
        this._ownedMaterials.push(std);
      } else if (mat && 'envMapIntensity' in mat) {
        mat.envMapIntensity = 4;
      }
    });

    this.group.add(this.object);
  }

  fitObject(targetSize) {
    if (!this.object) return;
    const s = targetSize / this._objMaxExtent;
    this.object.scale.setScalar(s);
    this.object.position.set(-this._objCenter.x * s, -this._objCenter.y * s, -this._objCenter.z * s);
    this.objectSize = this._objSizeRaw.clone().multiplyScalar(s);
  }

  _initIceShell(iceGltf, snapshotPass) {
    const mode = this.caps.iceMode;
    if (mode === 'glass') {
      this.iceMaterial = new THREE.MeshPhysicalMaterial({
        transmission: 1,
        thickness: 0.5,
        ior: 1.31,
        roughness: 0.6,
        roughnessMap: this.frostPatch,
        metalness: 0,
        transparent: true,
        color: new THREE.Color(this.config.tint),
        attenuationColor: new THREE.Color(this.config.innerHue),
        attenuationDistance: 12,
        envMapIntensity: 1.8,
        dispersion: 0,
        normalMap: this.frostNormal,
        normalScale: new THREE.Vector2(0.55, 0.55),
        clearcoat: 0,
        clearcoatRoughness: 0.18,
      });
    } else if (mode === 'frost2' && snapshotPass) {
      snapshotPass.add(this);
      this._f2 = {
        uSnap: { value: snapshotPass.texture },
        uSnapSize: { value: snapshotPass.size },
        uThick: { value: 0.5 },
        uIor: { value: 1.31 },
        uAttColor: { value: new THREE.Color(this.config.innerHue) },
        uAttDist: { value: 12 },
      };
      const f2 = this._f2;
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(this.config.tint),
        roughness: 0.6,
        roughnessMap: this.frostPatch,
        metalness: 0,
        envMapIntensity: 1.8,
        normalMap: this.frostNormal,
        normalScale: new THREE.Vector2(0.55, 0.55),
      });
      mat.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, f2);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', `#include <common>\nvarying vec3 vF2W, vF2S;`)
          .replace(
            '#include <fog_vertex>',
            `#include <fog_vertex>\nvF2W = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvF2S = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));`
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>\nuniform mat4 projectionMatrix;\nuniform sampler2D uSnap;\nuniform vec2 uSnapSize;\nuniform float uThick, uIor, uAttDist;\nuniform vec3 uAttColor;\nvarying vec3 vF2W, vF2S;\n${FROST2_BICUBIC_GLSL}`
          )
          .replace(
            '#include <lights_physical_fragment>',
            `#include <lights_physical_fragment>\nmaterial.specularColor = mix(vec3(pow2((uIor - 1.0) / (uIor + 1.0))), diffuseColor.rgb, metalnessFactor);`
          )
          .replace(
            '#include <transmission_fragment>',
            `{\n  vec3 f2v = normalize(cameraPosition - vF2W);\n  vec3 f2n = inverseTransformDirection(normal, viewMatrix);\n  vec3 f2r = normalize(refract(-f2v, f2n, 1.0 / uIor)) * uThick * vF2S;\n  vec4 f2c = projectionMatrix * viewMatrix * vec4(vF2W + f2r, 1.0);\n  float f2lod = log2(uSnapSize.x) * material.roughness * clamp(uIor * 2.0 - 2.0, 0.0, 1.0);\n  vec3 f2t = f2Snap(uSnap, f2c.xy / f2c.w * 0.5 + 0.5, f2lod);\n  float f2d = length(f2r) / max(dot(f2n, f2v), 0.2);\n  vec3 f2a = exp(log(max(uAttColor, vec3(1e-4))) / uAttDist * f2d);\n  vec3 f2F = EnvironmentBRDF(f2n, f2v, material.specularColor, material.specularF90, material.roughness);\n  totalDiffuse = (1.0 - f2F) * material.diffuseColor * f2a * f2t;\n}`
          );
      };
      mat.customProgramCacheKey = () => 'frost2';
      this.iceMaterial = mat;
    } else {
      const mat = new THREE.MeshStandardMaterial({
        transparent: true,
        opacity: 0.32,
        alphaMap: this.frostPatch,
        roughness: 0.4,
        roughnessMap: this.frostPatch,
        metalness: 0,
        color: new THREE.Color(this.config.tint),
        envMapIntensity: 2.2,
        normalMap: this.frostNormal,
        normalScale: new THREE.Vector2(0.55, 0.55),
        depthWrite: false,
      });
      const rimCol = new THREE.Color(PALETTE.frost);
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uEdgeBoost = { value: 2.6 };
        shader.uniforms.uFresnelPower = { value: 2.4 };
        shader.uniforms.uRimStrength = { value: 0.5 };
        shader.uniforms.uRimColor = { value: rimCol };
        shader.fragmentShader = shader.fragmentShader
          .replace(
            'void main() {',
            `uniform float uEdgeBoost, uFresnelPower, uRimStrength;\nuniform vec3 uRimColor;\nvoid main() {`
          )
          .replace(
            '#include <opaque_fragment>',
            `#include <opaque_fragment>\nfloat _fres = pow(1.0 - clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0), uFresnelPower);\ngl_FragColor.a = clamp(gl_FragColor.a * mix(1.0, uEdgeBoost, _fres), 0.0, 1.0);\ngl_FragColor.rgb += uRimColor * (_fres * uRimStrength);`
          );
      };
      this.iceMaterial = mat;
    }

    const fallbackGeo = new RoundedBoxGeometry(2.6, 2.6, 2.6, 4, 0.3);
    this.iceMesh = new THREE.Mesh(fallbackGeo, this.iceMaterial);
    this.iceMesh.frustumCulled = false;
    if (this._f2) this.iceMesh.renderOrder = -0.5;
    this.iceMesh.layers.enable(LAYERS.OCCLUDER);
    this.group.add(this.iceMesh);

    if (iceGltf?.scene) this._applyIceGLB(iceGltf);
  }

  _applyIceGLB(gltf) {
    gltf.scene.updateMatrixWorld(true);
    let srcMesh = null;
    gltf.scene.traverse((c) => {
      if (!srcMesh && c.isMesh && c.geometry) srcMesh = c;
    });
    if (!srcMesh || !this.iceMesh) return;

    const srcGeo = srcMesh.geometry;
    const mat4 = srcMesh.matrixWorld;
    const pos = srcGeo.attributes.position;
    const v = new THREE.Vector3();
    const baked = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mat4);
      baked[i * 3] = v.x;
      baked[i * 3 + 1] = v.y;
      baked[i * 3 + 2] = v.z;
    }

    let geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(baked, 3));
    if (srcGeo.index) geo.setIndex(srcGeo.index.clone());

    const welded = mergeVertices(geo, 1e-4);
    geo.dispose();
    geo = welded;
    geo.computeBoundingBox();

    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    geo.boundingBox.getSize(size);
    geo.boundingBox.getCenter(center);
    geo.translate(-center.x, -center.y, -center.z);

    const maxDim = Math.max(size.x, size.y, size.z) || 1;
    const scale = (this.config.crystalSize ?? DEFAULT_SIZE) / maxDim;
    geo.scale(scale, scale, scale);
    if (!geo.attributes.uv) makePlanarUVs(geo);
    geo.computeVertexNormals();
    geo.computeBoundingBox();

    this.iceMesh.geometry.dispose();
    this.iceMesh.geometry = geo;
    this._iceFromGLB = true;
    this.crystalSize = size.clone().multiplyScalar(scale);

    const minDim = Math.min(this.crystalSize.x, this.crystalSize.y, this.crystalSize.z);
    this.figureTarget = minDim * FIGURE_RATIO;
    this.fitObject(this.figureTarget);

    const thick = clamp01((minDim * 0.25 - 0.25) / 0.45) * 0.45 + 0.25;
    if ('thickness' in this.iceMaterial) this.iceMaterial.thickness = thick;
    if (this._f2) this._f2.uThick.value = thick;
  }

  _applyDragRotation(yaw, pitch, camera) {
    if (yaw === 0 && pitch === 0) return;
    if (!camera) return;
    this._camRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this._qYaw.setFromAxisAngle(this._upAxis, yaw);
    this._qPitch.setFromAxisAngle(this._camRight, pitch);
    this._qDelta.copy(this._qYaw).multiply(this._qPitch);
    this.group.quaternion.premultiply(this._qDelta);
  }

  beginDrag() {
    this._dragging = true;
    this._velYaw = 0;
    this._velPitch = 0;
    this._pendingYaw = 0;
    this._pendingPitch = 0;
    this._lastInteract = performance.now();
  }

  dragRotate(yaw, pitch) {
    this._pendingYaw += yaw;
    this._pendingPitch += pitch;
    this._lastInteract = performance.now();
  }

  endDrag(releasePower = 1.2) {
    this._dragging = false;
    this._velYaw *= releasePower;
    this._velPitch *= releasePower;
    this._lastInteract = performance.now();
  }

  update({ elapsed, delta, cameraRig }) {
    const dt = Math.min(delta, 100) / 1000;
    const t = elapsed / 1000;
    const now = performance.now();

    const wantAuto = (this._dragging ? 0 : now - this._lastInteract > 1500 ? 1 : 0) * this.motion;
    if (this.afHold != null) {
      this.autoFactor = this.afHold;
    } else {
      this.autoFactor += (wantAuto - this.autoFactor) * 0.03;
    }
    const af = this.autoFactor;
    const cam = cameraRig?.instance;

    if (this._dragging) {
      this._applyDragRotation(this._pendingYaw, this._pendingPitch, cam);
      this._velYaw += (this._pendingYaw - this._velYaw) * 0.35;
      this._velPitch += (this._pendingPitch - this._velPitch) * 0.35;
      this._pendingYaw = 0;
      this._pendingPitch = 0;
    } else {
      if (Math.abs(this._velYaw) > 1e-5 || Math.abs(this._velPitch) > 1e-5) {
        this._applyDragRotation(this._velYaw, this._velPitch, cam);
        const friction = cameraRig?.dragCfg?.friction ?? 0.985;
        this._velYaw *= friction;
        this._velPitch *= friction;
      }
      if (af > 1e-4) {
        this._spinEuler.set(
          this.spin.x * this.spinScale * dt * af,
          this.spin.y * this.spinScale * dt * af,
          this.spin.z * this.spinScale * dt * af
        );
        this._spinQ.setFromEuler(this._spinEuler);
        this.group.quaternion.multiply(this._spinQ);
      }
    }
    this.group.quaternion.normalize();

    const seed = this.floatSeed;
    this.group.position.set(
      this.basePos.x + (Math.sin(t * 0.23 + seed) + 0.5 * Math.sin(t * 0.15 + seed * 1.7)) * FLOAT_AMP.x * af,
      this.basePos.y + (Math.sin(t * 0.31 + seed * 1.3) + 0.5 * Math.sin(t * 0.19 + seed * 2.1)) * FLOAT_AMP.y * af,
      this.basePos.z + Math.sin(t * 0.17 + seed * 0.7) * FLOAT_AMP.z * af
    );

    if (cameraRig?.getParallaxOffset) {
      cameraRig.getParallaxOffset(this._parallax, cameraRig.parallaxLayers.block);
      this.group.position.x += this._parallax.x * af;
      this.group.position.y += this._parallax.y * af;
    }
  }

  dispose() {
    this.scene.remove(this.group);
    this._ownedMaterials.forEach((m) => m.dispose());
    this._ownedTextures.forEach((t) => t.dispose());
    this.iceMesh?.geometry.dispose();
    this.iceMaterial?.dispose();
  }
}

export function createShowcase({ scene, assets, caps, snapshotPass }) {
  const blocks = BLOCK_CONFIGS.map((cfg) => new CrystalBlock(cfg, { scene, assets, caps, snapshotPass }));
  const lookTargets = BLOCK_CONFIGS.map((b) => ({ t: b.t, position: b.position.clone() })).sort((a, b) => a.t - b.t);

  return {
    blocks,
    lookTargets,
    update(ctx) {
      for (const b of blocks) b.update(ctx);
    },
    dispose() {
      for (const b of blocks) b.dispose();
    },
  };
}
