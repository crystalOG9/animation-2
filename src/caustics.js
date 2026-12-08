import * as THREE from 'three';

export const CAUSTIC_PARS_GLSL = /* glsl */ `
uniform sampler2D uCaustic;
uniform float uCausticTime;
float causticSample(vec2 cw) {
  float ca = texture2D(uCaustic, cw * 0.085 + vec2(uCausticTime * 0.013, uCausticTime * 0.007)).r;
  float cb = texture2D(uCaustic, cw * 0.041 + vec2(-uCausticTime * 0.009, uCausticTime * 0.011)).r;
  return min(ca, cb);
}
`;

export const CAUSTIC_PEAK_GAIN = 0.15;

export function createCaustics({ renderer, caps }) {
  const motion = caps.reducedMotion ? 0 : 1;
  const size = 512;

  const rt = new THREE.WebGLRenderTarget(size, size, {
    depthBuffer: false,
    stencilBuffer: false,
  });
  rt.texture.wrapS = THREE.RepeatWrapping;
  rt.texture.wrapT = THREE.RepeatWrapping;
  rt.texture.generateMipmaps = true;
  rt.texture.minFilter = THREE.LinearMipmapLinearFilter;

  const bakeMat = new THREE.ShaderMaterial({
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      float phash(vec2 p, float period) {
        p = mod(p, period);
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
      }
      float pnoise(vec2 p, float period) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(phash(i, period), phash(i + vec2(1.0, 0.0), period), f.x),
          mix(phash(i + vec2(0.0, 1.0), period), phash(i + vec2(1.0, 1.0), period), f.x),
          f.y
        );
      }
      float ridge(float n) { return 1.0 - abs(2.0 * n - 1.0); }
      void main() {
        float r1 = ridge(pnoise(vUv * 6.0, 6.0));
        float r2 = ridge(pnoise(vUv * 12.0 + 3.7, 12.0));
        float c = pow(r1 * 0.62 + r2 * 0.38, 5.0) * 1.7;
        gl_FragColor = vec4(vec3(c), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  });

  const quadGeo = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(quadGeo, bakeMat);
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const prevRt = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.render(quad, ortho);
  renderer.setRenderTarget(prevRt);
  quadGeo.dispose();
  bakeMat.dispose();

  const uniforms = {
    uCaustic: { value: rt.texture },
    uCausticTime: { value: 0 },
    uCausticGain: { value: 0 },
    uCausticColor: { value: new THREE.Color('#e8f4ff') },
  };

  const applied = new WeakSet();
  let iceTagged = false;

  function apply(material) {
    if (!material || applied.has(material)) return;
    applied.add(material);

    const prevCompile = material.onBeforeCompile;
    material.onBeforeCompile = (shader, r) => {
      if (prevCompile) prevCompile.call(material, shader, r);
      shader.uniforms.uCaustic = uniforms.uCaustic;
      shader.uniforms.uCausticTime = uniforms.uCausticTime;
      shader.uniforms.uCausticGain = uniforms.uCausticGain;
      shader.uniforms.uCausticColor = uniforms.uCausticColor;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>\nvarying vec3 vCauW;\nvarying vec3 vCauN;`
        )
        .replace(
          '#include <fog_vertex>',
          `#include <fog_vertex>\nvCauW = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvCauN = normalize(mat3(modelMatrix) * normal);`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>\n${CAUSTIC_PARS_GLSL}\nuniform float uCausticGain;\nuniform vec3 uCausticColor;\nvarying vec3 vCauW;\nvarying vec3 vCauN;`
        )
        .replace(
          '#include <dithering_fragment>',
          `#include <dithering_fragment>\n{\n  float cauUp = pow(max(vCauN.y, 0.0), 2.0);\n  float cauG = uCausticGain * cauUp;\n  if (cauG > 0.002) {\n    gl_FragColor.rgb += uCausticColor * (causticSample(vCauW.xz) * cauG);\n  }\n}`
        );
    };

    const prevKey = material.customProgramCacheKey?.bind(material);
    material.customProgramCacheKey = () => (prevKey ? prevKey() : '') + '|caustics';
    material.needsUpdate = true;
  }

  return {
    uniforms,
    apply,
    update({ elapsed, progress, atmosphere, showcase }) {
      if (!iceTagged && showcase?.blocks?.length) {
        for (const b of showcase.blocks) apply(b.iceMaterial);
        iceTagged = true;
      }
      uniforms.uCausticTime.value = elapsed * 0.001 * motion;
      if (atmosphere) {
        const w = atmosphere.zoneWeights(progress);
        uniforms.uCausticGain.value = CAUSTIC_PEAK_GAIN * w.surface;
      }
    },
    dispose() {
      rt.dispose();
    },
  };
}
