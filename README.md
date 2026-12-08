# Underwater Crystal Dive (`animation 2`)

Standalone real-time 3D underwater scroll & interactive animation built with Vite, Three.js (`0.182.0`), GSAP, and Lenis. Zero DOM UI overlays or 3D text — pure visual 3D choreography from ocean surface sunlight down to the abyssal floor.

## Sequence & Interactions

1. **Intro Sweep (0–3.2 s):** Curved 3D camera orbit and pull-back around Crystal Block 01 with subtle chromatic pinch settle.
2. **Surface Sculptures (`0 m` → `~180 m`):** Three rotating, frosted refractive ice crystal blocks encasing sculpted figures (`baby_angel_opt.glb`, `nike.glb`, `angel_sculpture_opt.glb`). Drag horizontally/vertically on any block to spin it with momentum; volumetric god rays and animated caustics play across crystal surfaces.
3. **Mid-Water Aurora (`~180 m` → `4,000 m`):** Volumetric emerald/violet/cyan aurora ribbons paired with a cursor-driven fluid wake field, caustic light pockets, and drifting marine snow / dust motes.
4. **GPU Boid Fish School (`4,000 m`):** Ping-pong GPGPU compute simulation (`GPUComputationRenderer`) swirling in a 3D toroidal vortex with mouse/velocity scatter, bioluminescent spark bursts, and shockwaves.
5. **Waterline Breach & Goldfish Abyss (`4,000 m` → `4,800 m`):** Animated surface waterline crossing with refractive rings, rising bubble veil, swimming goldfish (`pez_goldfish_hi.glb` / `pez_goldfish_mid.glb`) with spine-bend vertex shader, cursor chase/avoidance, bubble trail, tail wake distortion, and deep abyssal shooting stars.

## Commands

```bash
npm install
npm run dev
npm run build
npm run preview
```
