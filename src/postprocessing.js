import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { LAYERS } from './utils.js';
import { WATERLINE_RING_GLSL } from './waterline.js';

const STRENGTH_EPS = 0.02;
const VOL_QUAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const L_REF = (() => {
  const c = [25, 35, 45].map((v) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  });
  const lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return lum > 0.008856 ? 116 * Math.cbrt(lum) - 16 : 903.3 * lum;
})();

const LAB_LOOK_GLSL = /* glsl */ `
  vec3 labLook(vec3 c) {
    const mat3 OUT_INV = mat3(
      vec3(0.643038, 0.059269, 0.005962),
      vec3(0.311187, 0.931436, 0.063929),
      vec3(0.045775, 0.009295, 0.930118)
    );
    const mat3 IN_INV = mat3(
      vec3(1.764741, -0.147028, -0.036337),
      vec3(-0.675778, 1.160252, -0.162436),
      vec3(-0.088963, -0.013224, 1.198773)
    );
    vec3 y = clamp(OUT_INV * clamp(c, 0.0, 0.98), 0.0, 0.98);
    vec3 A = 0.983729 * y - 1.0;
    vec3 B = 0.432951 * y - 0.0245786;
    vec3 C = 0.238081 * y + 0.000090537;
    vec3 x = (-B - sqrt(max(B * B - 4.0 * A * C, 0.0))) / (2.0 * A);
    return max(IN_INV * x * 0.6, 0.0);
  }
`;

class FloorComposer extends EffectComposer {
  _px() {
    return [
      Math.max(1, Math.floor(this._width * this._pixelRatio)),
      Math.max(1, Math.floor(this._height * this._pixelRatio)),
    ];
  }

  setSize(width, height) {
    this._width = width;
    this._height = height;
    const [pw, ph] = this._px();
    this.renderTarget1.setSize(pw, ph);
    this.renderTarget2.setSize(pw, ph);
    for (const pass of this.passes) pass.setSize(pw, ph);
  }

  addPass(pass) {
    this.passes.push(pass);
    pass.setSize(...this._px());
  }

  insertPass(pass, index) {
    this.passes.splice(index, 0, pass);
    pass.setSize(...this._px());
  }
}

class SnapshotRenderPass extends RenderPass {
  constructor(scene, camera) {
    super(scene, camera);
    this.target = null;
    this.snap = null;
    this.fishModel = null;
    this._size = [1, 1];
  }

  setSamples(samples) {
    if ((this.target?.samples ?? 0) === samples) return;
    this.target?.dispose();
    this.target = samples
      ? new THREE.WebGLRenderTarget(this._size[0], this._size[1], {
          type: THREE.HalfFloatType,
          samples,
        })
      : null;
  }

  setSize(width, height) {
    this._size = [Math.max(1, width), Math.max(1, height)];
    this.target?.setSize(this._size[0], this._size[1]);
    this.snap?.setSize?.(this._size[0], this._size[1]);
  }

  attachSnapshot(snapshot) {
    this.snap = snapshot;
    snapshot?.setSize?.(this._size[0], this._size[1]);
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    this.snap?.render?.(renderer, this.camera, this.fishModel);
    super.render(renderer, writeBuffer, this.target ?? readBuffer, deltaTime, maskActive);
  }

  dispose() {
    this.target?.dispose();
  }
}

class VolumetricWaterPass extends Pass {
  constructor(scene, camera, scale = 0.5) {
    super();
    this.scene = scene;
    this.camera = camera;
    this.scale = scale;
    this.from = null;
    this.fold = false;
    this.strength = 1;
    this._showcase = null;
    this._fishModel = null;
    this._tagged = false;
    this._fishTagged = false;
    this._clearColor = new THREE.Color();

    this.rt = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this._depthMat = new THREE.MeshBasicMaterial({ colorWrite: false });
    this._composite = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tVolumetric: { value: null },
        uVolStrength: { value: 1 },
        uWaterOn: { value: 0 },
        uRingOn: { value: 0 },
        uCross: { value: 0 },
        uSwim: { value: 0 },
        uWakeOn: { value: 0 },
        uWaterTime: { value: 0 },
        uRing: { value: Array.from({ length: 4 }, () => new THREE.Vector4(0, 0, -99, 0)) },
        uRingE: { value: Array.from({ length: 4 }, () => new THREE.Vector2()) },
        uInvProj: { value: new THREE.Matrix4() },
        uCamWorldL: { value: new THREE.Matrix3() },
        uCamL: { value: new THREE.Vector3() },
        uAspect: { value: 1 },
        uWake: { value: Array.from({ length: 12 }, () => new THREE.Vector4()) },
        uWakeSeg: { value: Array.from({ length: 11 }, () => new THREE.Vector4()) },
        uWakeN: { value: 0 },
        uWakeBox: { value: new THREE.Vector4() },
        uFrontReach: { value: 0.9 },
        uDisp: { value: 1 },
      },
      vertexShader: /* glsl */ `
        uniform mat4 uInvProj;
        uniform mat3 uCamWorldL;
        varying vec2 vUv;
        varying vec3 vDirL;
        void main() {
          vUv = uv;
          vec4 v = uInvProj * vec4(position.xy, 1.0, 1.0);
          vDirL = uCamWorldL * (v.xyz / v.w);
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        ${WATERLINE_RING_GLSL}
        ${LAB_LOOK_GLSL}
        uniform sampler2D tDiffuse;
        uniform sampler2D tVolumetric;
        uniform float uVolStrength;
        uniform float uWaterOn, uRingOn, uCross, uSwim, uWakeOn, uAspect, uFrontReach, uDisp;
        uniform vec3 uCamL;
        uniform vec4 uWake[12];
        uniform vec4 uWakeSeg[11];
        uniform int uWakeN;
        uniform vec4 uWakeBox;
        varying vec2 vUv;
        varying vec3 vDirL;

        const vec3 LUM = vec3(0.2126, 0.7152, 0.0722);
        const float L_REF = ${L_REF.toFixed(5)};
        const vec3 REF_HUE = vec3(0.54, 1.06, 1.76);

        vec3 acesY(vec3 x) {
          const mat3 IN = mat3(
            vec3(0.59719, 0.07600, 0.02840),
            vec3(0.35458, 0.90834, 0.13383),
            vec3(0.04823, 0.01566, 0.83777)
          );
          const mat3 OUT = mat3(
            vec3(1.60475, -0.10208, -0.00327),
            vec3(-0.53108, 1.10813, -0.07276),
            vec3(-0.07367, -0.00605, 1.07602)
          );
          vec3 v = IN * (x / 0.6);
          vec3 a = v * (v + 0.0245786) - 0.000090537;
          vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
          return clamp(OUT * (a / b), 0.0, 1.0);
        }

        vec3 srgbEnc(vec3 y) {
          return mix(pow(y, vec3(0.41666)) * 1.055 - vec3(0.055), y * 12.92, vec3(lessThanEqual(y, vec3(0.0031308))));
        }

        vec3 srgbDec(vec3 e) {
          e = max(e, 0.0);
          return mix(pow(e * 0.9478672986 + vec3(0.0521327014), vec3(2.4)), e * 0.0773993808, vec3(lessThanEqual(e, vec3(0.04045))));
        }

        float lstarOf(vec3 y) {
          float Y = dot(y, LUM);
          return Y > 0.008856 ? 116.0 * pow(Y, 0.333333) - 16.0 : 903.3 * Y;
        }

        float yOfL(float L) {
          float t = (L + 16.0) / 116.0;
          return L > 8.0 ? t * t * t : L / 903.3;
        }

        void main() {
          vec2 uv = vUv;
          vec2 off = vec2(0.0);
          float focus = 0.0;
          float disp = 0.0;

          if (uWaterOn > 0.001) {
            vec3 d = normalize(vDirL);

            if (uRingOn > 0.001 && abs(d.y) > 1e-3) {
              float t = -uCamL.y / d.y;
              if (t > 0.0 && t < 160.0) {
                float k = uRingOn * exp(-t / 28.0) * smoothstep(0.06, 0.24, abs(d.y))
                        * smoothstep(0.8, 3.0, abs(uCamL.y));
                if (k > 0.01) {
                  vec3 hn = ringHN((uCamL + d * t).xz);
                  off += k * 0.011 * vec2(hn.y, hn.z * 0.7);
                  focus += k * clamp(hn.x * 2.2, -1.0, 1.0) * 0.6;
                  disp += k * min(length(hn.yz), 1.0);
                }
              }
            }

            if (uCross > 0.001) {
              vec3 P = uCamL + d * 3.0;
              if (abs(P.y) < uFrontReach) {
                float s = P.y - (0.35 * ringH(P.xz) + 0.035 * sin(P.x * 2.1 + uWaterTime * 2.6) + 0.022 * sin(P.x * 4.7 - uWaterTime * 3.9 + P.z));
                float g = exp(-s * s / 0.035);
                off.y += uCross * 0.03 * s / (abs(s) + 0.06) * g;
                off.x += uCross * 0.005 * sin(vUv.y * 38.0 + uWaterTime * 6.0) * g;
                focus += uCross * 0.25 * g * (1.0 - 2.0 * s * s / 0.035);
                disp += uCross * g;
              }
            }

            if (uSwim > 0.001) {
              off += uSwim * 0.0035 * vec2(
                sin(vUv.y * 8.0 + uWaterTime * 2.2) + 0.6 * sin(vUv.y * 15.0 - uWaterTime * 3.3 + vUv.x * 4.0),
                sin(vUv.x * 6.0 - uWaterTime * 1.8) + 0.6 * sin(vUv.x * 13.0 + uWaterTime * 2.7)
              );
            }

            if (uWakeOn > 0.001 && uWakeN > 1 && all(greaterThan(vUv, uWakeBox.xy)) && all(lessThan(vUv, uWakeBox.zw))) {
              vec2 p = vec2(vUv.x * uAspect, vUv.y);
              float best = 1e9;
              float bAge = 1.0;
              float bAlong = 0.0;
              float bSd = 0.0;
              vec2 bSide = vec2(0.0);

              for (int i = 0; i < 11; i++) {
                if (i >= uWakeN - 1) break;
                vec4 B = uWakeSeg[i];
                if (vUv.x < B.x || vUv.y < B.y || vUv.x > B.z || vUv.y > B.w) continue;
                vec2 a = vec2(uWake[i].x * uAspect, uWake[i].y);
                vec2 b = vec2(uWake[i + 1].x * uAspect, uWake[i + 1].y);
                vec2 ab = b - a;
                float L = length(ab);
                float h = clamp(dot(p - a, ab) / max(L * L, 1e-8), 0.0, 1.0);
                vec2 q = p - a - ab * h;
                float dd = dot(q, q);
                if (dd < best) {
                  best = dd;
                  bSide = vec2(-ab.y, ab.x) / max(L, 1e-6);
                  bSd = dot(q, bSide);
                  bAge = mix(uWake[i].z, uWake[i + 1].z, h);
                  bAlong = uWake[i].w + h * L;
                }
              }

              float w = mix(0.007, 0.046, sqrt(bAge));
              float ia = max(1.0 - bAge, 0.0);
              float A = exp2(1.8 * log2(max(ia, 1e-6))) * smoothstep(0.0, 0.05, bAge) * uWakeOn;
              if (A > 1e-3 && best < 16.0 * w * w) {
                float mea = w * 0.9 * bAge * sin(bAlong * 38.0 - uWaterTime * 2.4);
                float x = (bSd - mea) / w;
                float o = sqrt(max(best - bSd * bSd, 0.0)) / w;
                float e = exp(-x * x - o * o);
                float puff = 0.6 + 0.4 * sin(bAlong * 27.0 + uWaterTime * 1.3) * sin(bAlong * 11.0 - uWaterTime * 0.9);
                float a2 = A * puff;
                off += bSide * vec2(1.0 / uAspect, 1.0) * a2 * w * 1.2 * x * e;
                focus += a2 * (1.0 - 2.0 * x * x) * e * 0.5;
                disp += a2 * e;
              }
            }
          }

          vec4 vol = texture2D(tVolumetric, uv + off);
          float vs = uVolStrength;
          vec3 sc;
          if (dot(off, off) > 1e-9 && uDisp > 0.5) {
            float cd = 0.02 + 0.05 * clamp(disp, 0.0, 1.0);
            sc = vec3(
              texture2D(tDiffuse, uv + off * (1.0 + cd)).r,
              texture2D(tDiffuse, uv + off).g,
              texture2D(tDiffuse, uv + off * (1.0 - cd)).b
            );
          } else {
            sc = texture2D(tDiffuse, uv + off).rgb;
          }

          vec3 col = sc * (1.0 - clamp(vol.a, 0.0, 1.0) * vs) + vol.rgb * vs;

          if (abs(focus) > 0.006) {
            float f = clamp(focus, -0.8, 1.5);
            float dR = f > 0.0 ? f * (8.6073 - 0.2388 * f) : f * (7.4975 - 0.2101 * f);
            vec3 y = acesY(col);
            float L0 = lstarOf(y);
            bool own = false;
            vec3 yM = y;
            if (L0 > L_REF - 1.0) {
              yM = srgbDec(srgbEnc(y) * (1.0 + 0.45 * f) + vec3(0.45, 0.66, 0.78) * 0.015 * max(f, 0.0));
              float dP = lstarOf(yM) - L0;
              own = f > 0.0 ? dP > dR : dP < dR;
            }
            if (own) {
              y = yM;
            } else {
              float Yt = yOfL(max(L0 + dR, 0.0));
              float Y0 = dot(y, LUM);
              y = dR > 0.0 ? y + REF_HUE * (Yt - Y0) : y * (Yt / max(Y0, 1e-6));
            }
            col = labLook(y);
          }

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this._quad = new FullScreenQuad(this._composite);
    this.needsSwap = true;
  }

  setShowcase(showcase) {
    this._showcase = showcase;
    this._tagged = false;
  }

  setFishModel(model) {
    this._fishModel = model;
    this._fishTagged = false;
  }

  _tagOccluders() {
    if (!this._tagged && this._showcase?.blocks?.length) {
      for (const b of this._showcase.blocks) {
        b.group?.traverse?.((obj) => {
          if (obj.isMesh) obj.layers.enable(LAYERS.OCCLUDER);
        });
      }
      this._tagged = true;
    }
    if (!this._fishTagged && this._fishModel) {
      this._fishModel.traverse?.((obj) => {
        if (obj.isMesh) obj.layers.enable(LAYERS.OCCLUDER);
      });
      this._fishTagged = true;
    }
  }

  setSize(width, height) {
    this.rt.setSize(
      Math.max(1, Math.floor(width * this.scale)),
      Math.max(1, Math.floor(height * this.scale))
    );
  }

  render(renderer, writeBuffer, readBuffer) {
    this._tagOccluders();
    this._composite.uniforms.uVolStrength.value = this.strength;

    if (this.strength > STRENGTH_EPS) {
      const cam = this.camera;
      const savedMask = cam.layers.mask;
      const savedBg = this.scene.background;
      const savedAutoClear = renderer.autoClear;
      const savedAlpha = renderer.getClearAlpha();
      renderer.getClearColor(this._clearColor);

      renderer.setRenderTarget(this.rt);
      renderer.setClearColor(0, 0);
      renderer.autoClear = false;
      renderer.clear(true, true, false);

      this.scene.background = null;
      cam.layers.set(LAYERS.OCCLUDER);
      this.scene.overrideMaterial = this._depthMat;
      renderer.render(this.scene, cam);
      this.scene.overrideMaterial = null;

      cam.layers.set(LAYERS.VOLUMETRIC);
      renderer.render(this.scene, cam);

      cam.layers.mask = savedMask;
      this.scene.background = savedBg;
      renderer.setClearColor(this._clearColor, savedAlpha);
      renderer.autoClear = savedAutoClear;
    }

    this.needsSwap = !this.fold;
    if (!this.fold) {
      this._composite.uniforms.tDiffuse.value = (this.from?.target ?? readBuffer).texture;
      this._composite.uniforms.tVolumetric.value = this.rt.texture;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this._quad.render(renderer);
    }
  }

  dispose() {
    this.rt.dispose();
    this._depthMat.dispose();
    this._composite.dispose();
    this._quad.dispose();
  }
}

const VEIL_TAPS = 16;
const VEIL_SWITCH_SIGMA = 3;

class VeilBlurPyramid {
  constructor() {
    const mkTarget = () =>
      new THREE.WebGLRenderTarget(1, 1, {
        type: THREE.HalfFloatType,
        depthBuffer: false,
      });
    this.lv = {
      4: { a: mkTarget(), b: mkTarget() },
      8: { a: mkTarget(), b: mkTarget() },
    };
    this.out = this.lv[4].a;
    this._sizeVec = new THREE.Vector2();

    const baseOpts = {
      vertexShader: VOL_QUAD_VERT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    };

    const mkDown = (N) =>
      new FullScreenQuad(
        new THREE.ShaderMaterial({
          ...baseOpts,
          defines: {
            ACES_FILMIC_TONE_MAPPING: '',
            N,
          },
          uniforms: {
            tDiffuse: { value: null },
            uTexel: { value: new THREE.Vector2() },
            toneMappingExposure: { value: 1 },
            tVol: { value: null },
            uVolOn: { value: 0 },
            uVolS: { value: 1 },
          },
          fragmentShader: /* glsl */ `
            uniform sampler2D tDiffuse;
            uniform sampler2D tVol;
            uniform vec2 uTexel;
            uniform float uVolOn, uVolS;
            varying vec2 vUv;
            #include <tonemapping_pars_fragment>

            vec3 disp(vec3 h) {
              vec3 c = ACESFilmicToneMapping(h);
              return sRGBTransferOETF(vec4(c, 1.0)).rgb;
            }

            void main() {
              vec4 v = vec4(0.0);
              if (uVolOn > 0.5) {
                for (int y = 0; y < N / 2; y++) {
                  for (int x = 0; x < N / 2; x++) {
                    v += texture2D(tVol, vUv + uTexel * vec2(4.0 * float(x) - float(N) + 2.0, 4.0 * float(y) - float(N) + 2.0));
                  }
                }
                v /= float((N / 2) * (N / 2));
              }
              float va = 1.0 - clamp(v.a, 0.0, 1.0) * uVolS;
              vec3 vc = v.rgb * uVolS;
              vec3 c = vec3(0.0);
              for (int y = 0; y < N; y++) {
                for (int x = 0; x < N; x++) {
                  vec3 h = texture2D(tDiffuse, vUv + uTexel * vec2(2.0 * float(x) - float(N) + 1.0, 2.0 * float(y) - float(N) + 1.0)).rgb;
                  c += disp(h * va + vc);
                }
              }
              gl_FragColor = vec4(c / float(N * N), 1.0);
            }
          `,
        })
      );

    this.down = { 4: mkDown(2), 8: mkDown(4) };
    this.blur = new FullScreenQuad(
      new THREE.ShaderMaterial({
        ...baseOpts,
        defines: { TAPS: VEIL_TAPS },
        uniforms: {
          tDiffuse: { value: null },
          uDir: { value: new THREE.Vector2() },
          uOff: { value: new Float32Array(VEIL_TAPS) },
          uW: { value: new Float32Array(VEIL_TAPS) },
          uW0: { value: 1 },
          uN: { value: 0 },
        },
        fragmentShader: /* glsl */ `
          uniform sampler2D tDiffuse;
          uniform vec2 uDir;
          uniform float uOff[TAPS];
          uniform float uW[TAPS];
          uniform float uW0;
          uniform int uN;
          varying vec2 vUv;
          void main() {
            vec3 acc = texture2D(tDiffuse, vUv).rgb * uW0;
            for (int i = 0; i < TAPS; i++) {
              if (i >= uN) break;
              vec2 o = uDir * uOff[i];
              acc += (texture2D(tDiffuse, vUv + o).rgb + texture2D(tDiffuse, vUv - o).rgb) * uW[i];
            }
            gl_FragColor = vec4(acc, 1.0);
          }
        `,
      })
    );
  }

  _buildKernel(sigma) {
    const u = this.blur.material.uniforms;
    const k = -0.5 / (sigma * sigma);
    let count = 0;
    let norm = 1;
    for (let i = 0; i < VEIL_TAPS; i++) {
      const a = 2 * i + 1;
      const b = a + 1;
      const wa = Math.exp(k * a * a);
      const wb = Math.exp(k * b * b);
      const w = wa + wb;
      if (w < 1e-4) break;
      u.uOff.value[i] = (a * wa + b * wb) / w;
      u.uW.value[i] = w;
      norm += 2 * w;
      count++;
    }
    for (let i = 0; i < count; i++) u.uW.value[i] /= norm;
    u.uW0.value = 1 / norm;
    u.uN.value = count;
  }

  prepare(renderer, tex, sigma, volTex = null, volS = 1, forceEighth = false) {
    const imgW = tex.image?.width || 1;
    const imgH = tex.image?.height || 1;
    const viewW = renderer.getSize(this._sizeVec).x || imgW;
    const ratio = imgW / viewW;
    const s4 = (sigma * ratio) / 4;
    const lvl = forceEighth || s4 > VEIL_SWITCH_SIGMA ? 8 : 4;
    const bucket = this.lv[lvl];
    const w = Math.max(1, Math.round(imgW / lvl));
    const h = Math.max(1, Math.round(imgH / lvl));
    if (bucket.a.width !== w || bucket.a.height !== h) {
      bucket.a.setSize(w, h);
      bucket.b.setSize(w, h);
    }

    const savedRt = renderer.getRenderTarget();
    const savedAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    const du = this.down[lvl].material.uniforms;
    du.tDiffuse.value = tex;
    du.uTexel.value.set(1 / imgW, 1 / imgH);
    du.toneMappingExposure.value = renderer.toneMappingExposure;
    du.tVol.value = volTex;
    du.uVolOn.value = volTex ? 1 : 0;
    du.uVolS.value = volS;
    renderer.setRenderTarget(bucket.a);
    this.down[lvl].render(renderer);

    this._buildKernel(Math.max(0.35, (s4 * 4) / lvl));
    const bu = this.blur.material.uniforms;
    bu.tDiffuse.value = bucket.a.texture;
    bu.uDir.value.set(1 / w, 0);
    renderer.setRenderTarget(bucket.b);
    this.blur.render(renderer);

    bu.tDiffuse.value = bucket.b.texture;
    bu.uDir.value.set(0, 1 / h);
    renderer.setRenderTarget(bucket.a);
    this.blur.render(renderer);

    renderer.setRenderTarget(savedRt);
    renderer.autoClear = savedAutoClear;
    this.out = bucket.a;
  }

  dispose() {
    for (const b of Object.values(this.lv)) {
      b.a.dispose();
      b.b.dispose();
    }
    for (const q of [this.down[4], this.down[8], this.blur]) {
      q.material.dispose();
      q.dispose();
    }
  }
}

class VeilPass extends Pass {
  constructor(pyramid) {
    super();
    this.veil = pyramid;
    this.needsSwap = false;
    this.enabled = false;
    this.sigma = 0;
    this.vol = null;
    this.volS = 1;
    this.eighth = false;
    this.src = null;
    this.target = null;
  }

  render(renderer, _writeBuffer, readBuffer) {
    this.veil.prepare(
      renderer,
      (this.src ?? readBuffer).texture,
      this.sigma,
      this.vol,
      this.volS,
      this.eighth
    );
    if (this.target) this.target.value = this.veil.out.texture;
  }
}

class ExtendedOutputPass extends OutputPass {
  constructor() {
    super();
    this.foldSrc = null;
    Object.assign(this.uniforms, {
      tVeil: { value: null },
      tVol: { value: null },
      uVolFold: { value: 0 },
      uVolS: { value: 1 },
      uPinch: { value: 0 },
      uPinchCA: { value: new THREE.Vector2(0.15, 0.6 * 0.18) },
      uFocOn: { value: 0 },
      uFocK: { value: 0 },
      uFocArr: { value: 0 },
      uFocAsp: { value: 1 },
      uFocInvR: { value: 0 },
    });

    this.material.fragmentShader = this.material.fragmentShader
      .replace(
        'uniform sampler2D tDiffuse;',
        /* glsl */ `
          uniform sampler2D tDiffuse;
          uniform float uPinch;
          uniform vec2 uPinchCA;
          uniform sampler2D tVol;
          uniform float uVolFold, uVolS;
          uniform sampler2D tVeil;
          uniform float uFocOn, uFocK, uFocArr, uFocAsp, uFocInvR;
        `
      )
      .replace(
        'gl_FragColor = texture2D( tDiffuse, vUv );',
        /* glsl */ `
          gl_FragColor = texture2D( tDiffuse, vUv );
          if (uVolFold > 0.5) {
            vec4 vol = texture2D(tVol, vUv);
            gl_FragColor.rgb = gl_FragColor.rgb * (1.0 - clamp(vol.a, 0.0, 1.0) * uVolS) + vol.rgb * uVolS;
          }
          if (uPinch > 0.0) {
            vec2 pd = vUv - 0.5;
            float pca = (uPinchCA.x * dot(pd, pd) * 2.0 + uPinchCA.y) * 0.03 * uPinch;
            gl_FragColor.r = texture2D(tDiffuse, vUv + pd * pca).r;
            gl_FragColor.b = texture2D(tDiffuse, vUv - pd * pca).b;
          }
        `
      )
      .replace(
        /}\s*$/,
        /* glsl */ `
          if (uFocOn > 0.5) {
            float fr = length((vUv - 0.5) * vec2(uFocAsp, 1.0));
            float fe = smoothstep(0.10, 0.80, fr);
            float frad = uFocK * (0.0045 * (1.0 - uFocArr) + 0.016 * fe * (1.0 - 0.45 * uFocArr));
            vec3 fc = mix(gl_FragColor.rgb, texture2D(tVeil, vUv).rgb, clamp(frad * uFocInvR, 0.0, 1.0));
            gl_FragColor.rgb = fc * (1.0 - 0.12 * uFocK * smoothstep(0.35, 0.95, fr));
          }
        }
        `
      );
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    const src = this.foldSrc || readBuffer;
    super.render(renderer, writeBuffer, src, deltaTime, maskActive);
  }
}

export function createPostProcessing({ renderer, scene, cameraRig, sizes, caps, frostSnapshot }) {
  const focus = {
    k: 0,
    arrive: 0,
    toward: 0,
    u: -1,
    seg: -1,
    dir: 1,
    dirS: 1,
    moving: false,
    trip: 0,
  };

  let pinch = 0;
  let crossSeg = -1;
  let waterBound = false;
  let unfoldOnce = 0;
  const mat3Scratch = new THREE.Matrix3();

  function getDpr() {
    const raw = sizes.pixelRatio || window.devicePixelRatio || 1;
    const dpr = caps?.dpr
      ? caps.dpr(sizes.width, sizes.height, raw)
      : Math.min(raw, caps?.dprCap ?? 2);
    sizes.pointRatio = dpr;
    return dpr;
  }

  function getSamples() {
    return caps?.tier === 'high' && !caps?.isMobile && !caps?.isSoftware ? 2 : 0;
  }

  const baseRt = new THREE.WebGLRenderTarget(sizes.width, sizes.height, {
    type: THREE.HalfFloatType,
  });
  const composer = new FloorComposer(renderer, baseRt);
  composer.setSize(sizes.width, sizes.height);
  composer.setPixelRatio(getDpr());

  const renderPass = new SnapshotRenderPass(scene, cameraRig.instance);
  composer.addPass(renderPass);
  renderPass.setSamples(getSamples());
  if (frostSnapshot) renderPass.attachSnapshot(frostSnapshot);

  const volumetricPass = new VolumetricWaterPass(scene, cameraRig.instance, 0.5);
  volumetricPass.from = renderPass;
  composer.addPass(volumetricPass);

  const veil = new VeilBlurPyramid();
  const veilPass = new VeilPass(veil);
  composer.addPass(veilPass);

  const outputPass = new ExtendedOutputPass();
  composer.addPass(outputPass);
  veilPass.target = outputPass.uniforms.tVeil;

  function updateFocus(u, dt) {
    const reduced = Boolean(caps?.reducedMotion);
    const seg = u >= 0 ? crossSeg : -1;
    const isMoving = seg >= 0 && u > 0.002 && u < 0.998;
    if (isMoving && (!focus.moving || seg !== focus.seg)) {
      focus.trip++;
      focus.dir = focus.dirS = u < 0.5 ? 1 : -1;
    } else if (isMoving && Math.abs(u - focus.u) > 1e-5) {
      focus.dir = u > focus.u ? 1 : -1;
    }

    focus.dirS += (focus.dir - focus.dirS) * (1 - Math.exp(-Math.min(0.1, Math.max(0, dt)) / 0.12));
    focus.moving = isMoving;
    focus.seg = seg;
    focus.u = u;

    const towardMix = 0.5 + 0.5 * focus.dirS;
    focus.toward = u >= 0 ? towardMix * u + (1 - towardMix) * (1 - u) : 0;

    const kRaw =
      u >= 0 && !reduced
        ? THREE.MathUtils.smoothstep(u, 0.03, 0.25) * (1 - THREE.MathUtils.smoothstep(u, 0.72, 0.95))
        : 0;
    focus.k = kRaw > 0.001 ? kRaw : 0;
    focus.arrive = THREE.MathUtils.smoothstep(focus.toward, 0.55, 0.9);

    const outU = outputPass.uniforms;
    const active = focus.k > 0;
    outU.uFocOn.value = active ? 1 : 0;
    veilPass.enabled = active;
    if (!active) return;

    const asp = sizes.width / Math.max(1, sizes.height);
    const h = sizes.height;
    const scale = composer.renderTarget1.width / Math.max(1, sizes.width);
    const edgeSpan = THREE.MathUtils.smoothstep(0.5 * Math.hypot(asp, 1), 0.1, 0.8);
    const radius = focus.k * (0.0045 * (1 - focus.arrive) + 0.016 * edgeSpan * (1 - 0.45 * focus.arrive));
    const sigma = Math.max(0.25, (radius * h) / 2);
    const blurStep = Math.hypot(Math.max(0.35 * 8, sigma * scale), 0.5 * 8) / Math.max(1e-4, scale);

    outU.uFocK.value = focus.k;
    outU.uFocArr.value = focus.arrive;
    outU.uFocAsp.value = asp;
    outU.uFocInvR.value = h / Math.max(1, 2 * blurStep);
    veilPass.sigma = sigma;
    veilPass.eighth = true;
  }

  function updateWaterUniforms(waterline, dt) {
    if (!waterline) return;
    const u = volumetricPass._composite.uniforms;
    if (!waterBound) {
      waterBound = true;
      u.uRing.value = waterline.rings;
      u.uRingE.value = waterline.ringE;
      u.uWake.value = waterline.post.wake;
      u.uWakeSeg.value = waterline.post.wakeSeg;
      u.uWakeBox.value = waterline.post.wakeBox;
    }

    const cam = cameraRig.instance;
    cam.updateMatrixWorld();
    waterline.updatePost(cam, Math.min(0.1, Math.max(0, dt)));

    const wp = waterline.post;
    const on = wp.ringOn > 0 || wp.cross > 0.001 || wp.swim > 0.001 || wp.wakeOn > 0;
    u.uWaterOn.value = on ? 1 : 0;
    if (!on) return;

    u.uWaterTime.value = waterline.clock;
    u.uRingOn.value = wp.ringOn;
    u.uCross.value = wp.cross;
    u.uSwim.value = wp.swim;
    u.uWakeOn.value = wp.wakeOn;
    u.uWakeN.value = wp.wakeN;
    u.uInvProj.value.copy(cam.projectionMatrixInverse);
    mat3Scratch.setFromMatrix4(cam.matrixWorld);
    u.uCamWorldL.value.multiplyMatrices(waterline.rotInv, mat3Scratch);
    waterline.toLab(cam.position, u.uCamL.value);
    u.uAspect.value = sizes.width / Math.max(1, sizes.height);
    u.uFrontReach.value = Math.min(0.9, wp.frontReach);
    u.uDisp.value = wp.disp;
  }

  function applyFold() {
    const outU = outputPass.uniforms;
    const waterActive = volumetricPass._composite.uniforms.uWaterOn.value > 0.001;
    const fold = !(unfoldOnce > 0) && !(pinch > 0) && !waterActive;
    volumetricPass.fold = fold;
    outputPass.foldSrc = fold ? (volumetricPass.from?.target ?? null) : null;
    veilPass.src = outputPass.foldSrc;

    outU.uVolFold.value = fold ? 1 : 0;
    outU.tVol.value = volumetricPass.rt.texture;
    outU.uVolS.value = volumetricPass.strength > STRENGTH_EPS ? volumetricPass.strength : 0;
    outU.uPinch.value = pinch;

    veilPass.vol = fold && outU.uFocOn.value > 0.5 ? volumetricPass.rt.texture : null;
    veilPass.volS = outU.uVolS.value;
  }

  return {
    composer,
    renderPass,
    volumetricPass,
    outputPass,
    focus,
    get volumetricRt() {
      return volumetricPass.rt;
    },
    get pinch() {
      return pinch;
    },
    set pinch(v) {
      pinch = v;
    },
    setShowcase(showcase) {
      volumetricPass.setShowcase(showcase);
    },
    setFishModel(model) {
      renderPass.fishModel = model;
      volumetricPass.setFishModel(model);
    },
    resize() {
      composer.setSize(sizes.width, sizes.height);
      composer.setPixelRatio(getDpr());
      renderPass.setSamples(getSamples());
    },
    update({ delta, progress, scroll, waterline }) {
      const dt = delta * 0.001;
      updateWaterUniforms(waterline, dt);

      const crossing = scroll?.crossingOfT?.(THREE.MathUtils.clamp(progress ?? 0, 0, 1)) ?? null;
      crossSeg = crossing ? crossing.seg : -1;
      updateFocus(crossing ? crossing.u : -1, dt);
      applyFold();
      if (unfoldOnce > 0) unfoldOnce--;

      composer.render(dt);
    },
    dispose() {
      veil.dispose();
      volumetricPass.dispose();
      renderPass.dispose();
      outputPass.dispose?.();
      composer.dispose();
    },
  };
}
