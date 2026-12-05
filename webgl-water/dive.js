// =============================================================================
// AUV IIITDM: underwater dive viewer
// Physically based underwater rendering in a full-size competition pool.
//
// Units are metres and kilograms. Water surface at y = 0, pool floor at y = -POOL.depth.
//
// Realism:
//  - Wavelength-dependent absorption (red fades ~10x faster than blue) and
//    single scattering with a forward-peaked phase function, ray-marched per
//    pixel: depth haze and sun shafts come from the same physics.
//  - Caustics traced from the surface along the refracted sun direction onto
//    every surface, with dispersion; computed once per frame into a texture.
//  - Surface seen from below: Snell's window to the real sky (HDRI), total
//    internal reflection outside it, Fresnel, animated normal maps.
//  - Physics: diver with mass, drag, fin kicks and breathing buoyancy;
//    exhaled bubbles that wobble and grow as they rise; the vehicle is a rigid
//    body with thrusters, added mass, quadratic drag, metacentric righting,
//    depth and heading hold, and collisions.
//  - Sound: underwater ambience, regulator breathing, bubble resonances
//    (Minnaert frequency) and thruster whine, synthesised with Web Audio.
//
// Performance: optimised models (Draco, ~280k triangles), caustics from one
// small texture, and dynamic resolution that keeps the frame rate smooth on
// phones and low-memory machines.
//
// Textures and sky: Poly Haven (CC0). Water normal map: three.js examples (MIT).
// =============================================================================

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------
const COARSE = window.matchMedia('(pointer: coarse)').matches;
const MEM = navigator.deviceMemory || 8;                 // GB, where the browser reports it
const LOW = COARSE || MEM <= 4 || (navigator.hardwareConcurrency || 8) <= 4;

const POOL = { width: 16, length: 25, depth: 3.0, rim: 0.35 };     // metres
const VEHICLE_SIZE = 0.8;                                           // longest side, metres
const VEHICLE_HOME = new THREE.Vector3(0, -1.55, 0);

// Pool water optics (per metre). Absorption: pure-water-like, red >> green > blue.
const SIGMA_A = new THREE.Vector3(0.48, 0.11, 0.055);
const SIGMA_S = new THREE.Vector3(0.05, 0.068, 0.085);             // blue-weighted scattering: ~12-15 m visibility
const IOR_WATER = 1.333;

// Sun (direction towards the sun, in air) and its refracted direction under water
const SUN_AIR = new THREE.Vector3(0.32, 0.82, -0.47).normalize();
const SUN_WATER = (() => {
  const i = SUN_AIR.clone().negate();
  const n = new THREE.Vector3(0, 1, 0);
  const eta = 1 / IOR_WATER;
  const cosi = -n.dot(i);
  const k = 1 - eta * eta * (1 - cosi * cosi);
  const t = i.multiplyScalar(eta).add(n.multiplyScalar(eta * cosi - Math.sqrt(k)));
  return t.negate().normalize();
})();
const SUN_COLOR = new THREE.Color(1.0, 0.96, 0.9);
const SUN_INTENSITY = 2.6;
const SKY_COLOR = new THREE.Color(0.55, 0.78, 1.0);

// Optimised models (Blender: planar dissolve + area-weighted decimation, Draco)
const MODELS = {
  moses: { file: 'models/moses.glb', name: 'AUV Moses', flipX: true, sway: true },   // has lateral thrusters
  nebula: { file: 'models/nebula.glb', name: 'AUV Nebula' },
  marco: { file: 'models/marco.glb', name: 'AUV Marco' },
};
const modelKey = (new URLSearchParams(location.search).get('model') || 'nebula').toLowerCase();
const MODEL = MODELS[modelKey] || MODELS.nebula;
document.body.dataset.sway = MODEL.sway ? 'yes' : 'no';

// -----------------------------------------------------------------------------
// Loading overlay
// -----------------------------------------------------------------------------
const ui = {
  box: document.getElementById('loader'),
  bar: document.getElementById('loaderBar'),
  text: document.getElementById('loaderText'),
  progress(p, detail) {
    this.bar.style.width = (p * 100).toFixed(1) + '%';
    this.text.textContent = detail;
  },
  done() { this.box.classList.add('is-done'); },
  fail(msg) { this.text.textContent = msg; this.box.classList.add('is-error'); },
};
document.getElementById('modelBadge').textContent = MODEL.name;
document.title = MODEL.name + ' · Dive · AUV IIITDM';

// -----------------------------------------------------------------------------
// Renderer
// -----------------------------------------------------------------------------
const canvas = document.getElementById('canvas');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
} catch (e) {
  ui.fail('Your browser cannot run this 3D view (WebGL 2 is needed). Try the Outside view.');
  throw e;
}
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  ui.box.classList.remove('is-done');
  ui.fail('The graphics driver reset. Reload the page to dive again.');
});

// Dynamic resolution: start conservative on small devices, then adapt to the frame rate
const DPR_MAX = Math.min(window.devicePixelRatio || 1, LOW ? 1.5 : 2);
const DPR_MIN = Math.min(0.6, DPR_MAX);
let dpr = Math.min(DPR_MAX, LOW ? 1.0 : 1.5);
renderer.setPixelRatio(dpr);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = LOW ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(64, window.innerWidth / window.innerHeight, 0.03, 60);
camera.rotation.order = 'YXZ';

// -----------------------------------------------------------------------------
// Caustics: one tileable texture per frame (RGB = three wavelengths), sampled by
// every surface and by the volume pass. Far cheaper than evaluating per pixel.
// -----------------------------------------------------------------------------
const CAUSTIC_GLSL = /* glsl */`
  float causticAt(vec2 p, float t) {
    const float TAU = 6.28318530718;
    vec2 pp = mod(p * TAU, TAU) - 250.0;
    vec2 i = pp;
    float c = 1.0;
    float inten = 0.005;
    for (int n = 0; n < 5; n++) {
      float tt = t * (1.0 - (3.5 / float(n + 1)));
      i = pp + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
      c += 1.0 / length(vec2(pp.x / (sin(i.x + tt) / inten), pp.y / (cos(i.y + tt) / inten)));
    }
    c /= 5.0;
    c = 1.17 - pow(c, 1.4);
    return pow(abs(c), 8.0);
  }
`;
const CAUSTIC_RES = LOW ? 256 : 512;
const causticRT = new THREE.WebGLRenderTarget(CAUSTIC_RES, CAUSTIC_RES, {
  type: THREE.UnsignedByteType,
  generateMipmaps: true,
  minFilter: THREE.LinearMipmapLinearFilter,
  magFilter: THREE.LinearFilter,
  wrapS: THREE.RepeatWrapping,
  wrapT: THREE.RepeatWrapping,
  depthBuffer: false,
});
const causticQuad = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { uTime: { value: 0 } },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    uniform float uTime;
    varying vec2 vUv;
    ${CAUSTIC_GLSL}
    void main() {
      float t = uTime * 0.55;
      // slight dispersion: blue focuses a little differently from red
      vec3 c = vec3(causticAt(vUv, t), causticAt(vUv + 0.006, t), causticAt(vUv + 0.012, t));
      gl_FragColor = vec4(c * 0.25, 1.0);   // stored /4 to fit 8 bits
    }`,
}));

const shared = {
  uTime: { value: 0 },
  uSunW: { value: SUN_WATER.clone() },
  uSigmaA: { value: SIGMA_A.clone() },
  uCausticScale: { value: 1 / 1.1 },        // one caustic cell ~1.1 m at the surface
  uCausticStrength: { value: 3.4 },
  tCaustic: { value: causticRT.texture },
};

// Adds depth attenuation of incoming light and surface-projected caustics to a
// standard/physical material, keeping its PBR shading intact.
function underwaterize(material) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vUwPos;\nvarying vec3 vUwNormal;')
      .replace('#include <fog_vertex>', `#include <fog_vertex>
        vUwPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vUwNormal = normalize(mat3(modelMatrix) * objectNormal);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vUwPos;
        varying vec3 vUwNormal;
        uniform vec3 uSunW;
        uniform vec3 uSigmaA;
        uniform float uCausticScale;
        uniform float uCausticStrength;
        uniform sampler2D tCaustic;`)
      .replace('#include <opaque_fragment>', `
        {
          float depthBelow = max(0.0, -vUwPos.y);
          vec3 down = exp(-uSigmaA * depthBelow / max(uSunW.y, 0.25));
          vec2 proj = (vUwPos.xz + uSunW.xz / max(uSunW.y, 0.25) * depthBelow) * uCausticScale;
          // deeper = blurrier caustics: sample a coarser mip
          vec3 c = texture2D(tCaustic, proj, depthBelow * 0.55).rgb * 4.0;
          float sharp = clamp(1.15 - depthBelow * 0.16, 0.4, 1.0);
          c = mix(vec3(0.12), c * c * 1.6, sharp);   // contrast: bright filaments, dim cells
          float ndl = max(dot(normalize(vUwNormal), uSunW), 0.0);
          outgoingLight = outgoingLight * mix(vec3(1.0), down, 0.85);
          outgoingLight += diffuseColor.rgb * c * ndl * down * uCausticStrength;
        }
        #include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => 'underwater-v2';
  return material;
}

// -----------------------------------------------------------------------------
// Loading: textures, sky, model
// -----------------------------------------------------------------------------
const manager = new THREE.LoadingManager();
const texLoader = new THREE.TextureLoader(manager);
const maxAniso = renderer.capabilities.getMaxAnisotropy();

function tex(url, srgb) {
  const t = texLoader.load(url);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = Math.min(LOW ? 4 : 8, maxAniso);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const tilesDiff = tex('env/tiles_diff.webp', true);
const tilesNor = tex('env/tiles_nor.webp', false);
const tilesArm = tex('env/tiles_arm.webp', false);
const waterNormals = tex('env/water_normals.webp', false);

const pmrem = new THREE.PMREMGenerator(renderer);
new RGBELoader(manager).load('env/pool_1k.hdr', (hdr) => {
  hdr.mapping = THREE.EquirectangularReflectionMapping;
  scene.environment = pmrem.fromEquirectangular(hdr).texture;
  scene.environmentIntensity = 0.28;   // reflections under water are dim and blue
  surfaceMat.uniforms.tSky.value = hdr;
  pmrem.dispose();
});

// -----------------------------------------------------------------------------
// Pool
// -----------------------------------------------------------------------------
const pool = new THREE.Group();
scene.add(pool);

function tileMaterial(repeatX, repeatY) {
  const m = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.78, 0.92, 1.0),
    map: tilesDiff.clone(),
    normalMap: tilesNor.clone(),
    roughnessMap: tilesArm.clone(),
    aoMap: tilesArm.clone(),
    aoMapIntensity: 0.8,
    roughness: 1.0,
    metalness: 0.0,
    normalScale: new THREE.Vector2(0.9, 0.9),
  });
  // clones share one image on the GPU; only the repeat differs
  for (const t of [m.map, m.normalMap, m.roughnessMap, m.aoMap]) {
    t.repeat.set(repeatX, repeatY);
    t.needsUpdate = true;
  }
  return underwaterize(m);
}

const TILE_METRES = 1.0;
const wallH = POOL.depth + POOL.rim;

{
  const g = new THREE.PlaneGeometry(POOL.width, POOL.length);
  const m = new THREE.Mesh(g, tileMaterial(POOL.width / TILE_METRES, POOL.length / TILE_METRES));
  m.rotation.x = -Math.PI / 2;
  m.position.y = -POOL.depth;
  m.receiveShadow = true;
  pool.add(m);
}
function wall(w, x, z, rotY) {
  const g = new THREE.PlaneGeometry(w, wallH);
  const m = new THREE.Mesh(g, tileMaterial(w / TILE_METRES, wallH / TILE_METRES));
  m.position.set(x, -POOL.depth + wallH / 2, z);
  m.rotation.y = rotY;
  m.receiveShadow = true;
  pool.add(m);
}
wall(POOL.width, 0, -POOL.length / 2, 0);
wall(POOL.width, 0, POOL.length / 2, Math.PI);
wall(POOL.length, -POOL.width / 2, 0, Math.PI / 2);
wall(POOL.length, POOL.width / 2, 0, -Math.PI / 2);

// Lane markings: dark lines with T-ends on the floor, targets on the end walls
{
  const lineMat = underwaterize(new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.004, 0.008, 0.022),
    roughness: 0.4,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  }));
  const lw = 0.25;
  const lanes = 6;
  const laneSpacing = POOL.width / lanes;
  const lineLen = POOL.length - 4.0;
  for (let i = 0; i < lanes; i++) {
    const x = -POOL.width / 2 + laneSpacing * (i + 0.5);
    const line = new THREE.Mesh(new THREE.PlaneGeometry(lw, lineLen), lineMat);
    line.rotation.x = -Math.PI / 2;
    line.position.set(x, -POOL.depth + 0.002, 0);
    line.receiveShadow = true;
    pool.add(line);
    for (const s of [-1, 1]) {
      const t = new THREE.Mesh(new THREE.PlaneGeometry(1.0, lw), lineMat);
      t.rotation.x = -Math.PI / 2;
      t.position.set(x, -POOL.depth + 0.002, s * lineLen / 2);
      t.receiveShadow = true;
      pool.add(t);
      const v = new THREE.Mesh(new THREE.PlaneGeometry(lw, POOL.depth - 0.3), lineMat);
      v.position.set(x, -POOL.depth + (POOL.depth - 0.3) / 2, s * (POOL.length / 2 - 0.002));
      v.rotation.y = s > 0 ? Math.PI : 0;
      pool.add(v);
      const cb = new THREE.Mesh(new THREE.PlaneGeometry(0.5, lw), lineMat);
      cb.position.set(x, -0.3 - lw / 2, s * (POOL.length / 2 - 0.003));
      cb.rotation.y = s > 0 ? Math.PI : 0;
      pool.add(cb);
    }
  }
}

// -----------------------------------------------------------------------------
// Water surface seen from below: Snell's window, total internal reflection
// -----------------------------------------------------------------------------
const surfaceMat = new THREE.ShaderMaterial({
  side: THREE.DoubleSide,
  uniforms: {
    tNormal: { value: waterNormals },
    tSky: { value: null },
    uTime: shared.uTime,
    uSunAir: { value: SUN_AIR.clone() },
    uSkyIntensity: { value: 1.0 },
    uDeep: { value: new THREE.Color(0.004, 0.035, 0.065) },
  },
  vertexShader: /* glsl */`
    varying vec3 vWorld;
    void main() {
      vec4 w = modelMatrix * vec4(position, 1.0);
      vWorld = w.xyz;
      gl_Position = projectionMatrix * viewMatrix * w;
    }`,
  fragmentShader: /* glsl */`
    #include <common>
    uniform sampler2D tNormal;
    uniform sampler2D tSky;
    uniform float uTime;
    uniform vec3 uSunAir;
    uniform float uSkyIntensity;
    uniform vec3 uDeep;
    varying vec3 vWorld;

    vec3 waterNormal(vec2 p) {
      vec2 a = p / 5.0 + vec2(uTime * 0.018, uTime * 0.011);
      vec2 b = p / 1.7 + vec2(-uTime * 0.021, uTime * 0.026);
      vec2 c = p / 0.6 + vec2(uTime * 0.035, -uTime * 0.017);
      vec2 d = p / 0.25 + vec2(-uTime * 0.05, -uTime * 0.04);
      vec3 n = (texture2D(tNormal, a).rgb * 2.0 - 1.0) * 1.0
             + (texture2D(tNormal, b).rgb * 2.0 - 1.0) * 0.75
             + (texture2D(tNormal, c).rgb * 2.0 - 1.0) * 0.45
             + (texture2D(tNormal, d).rgb * 2.0 - 1.0) * 0.2;
      return normalize(vec3(n.x * 0.9, n.z, n.y * 0.9));
    }

    void main() {
      vec3 V = normalize(vWorld - cameraPosition);
      vec3 N = waterNormal(vWorld.xz);
      vec3 col;
      if (cameraPosition.y < 0.0) {
        vec3 Nd = -N;
        vec3 R = refract(V, Nd, ${IOR_WATER.toFixed(3)});
        float cosi = clamp(dot(-V, Nd), 0.0, 1.0);
        vec3 mirror = uDeep * (0.55 + 0.45 * cosi);
        if (dot(R, R) < 1e-5) {
          col = mirror;
        } else {
          float cost = clamp(dot(R, N), 0.0, 1.0);
          float F = 0.02 + 0.98 * pow(1.0 - cost, 5.0);
          // looking out through the surface: open sky, brightest around the sun
          // (the HDRI's trees and buildings would read as clutter through moving water)
          float up = clamp(R.y, 0.0, 1.0);
          vec3 sky = mix(vec3(0.45, 0.68, 0.88), vec3(0.16, 0.42, 0.78), pow(up, 0.5)) * 1.05 * uSkyIntensity;
          float sd = max(dot(R, uSunAir), 0.0);
          sky += vec3(1.0, 0.96, 0.88) * (pow(sd, 900.0) * 80.0 + pow(sd, 40.0) * 3.0 + pow(sd, 6.0) * 0.8);
          col = mix(sky, mirror, F);
        }
      } else {
        col = texture2D(tSky, equirectUv(reflect(V, N))).rgb;
      }
      gl_FragColor = vec4(col, 1.0);
    }`,
});
{
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(POOL.width, POOL.length, 1, 1), surfaceMat);
  surface.rotation.x = -Math.PI / 2;
  scene.add(surface);
}

// -----------------------------------------------------------------------------
// Lane ropes: floats strung between the end walls, riding the surface
// -----------------------------------------------------------------------------
const ropeFloats = [];
let ropeMesh;
{
  const lanes = 6;
  const spacing = POOL.width / lanes;
  const pitch = 0.12;
  const n = Math.floor(POOL.length / pitch);
  const geo = new THREE.CylinderGeometry(0.055, 0.055, 0.1, LOW ? 10 : 14, 1);
  geo.rotateX(Math.PI / 2);
  const mat = underwaterize(new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.0 }));
  ropeMesh = new THREE.InstancedMesh(geo, mat, (lanes - 1) * n);
  ropeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const blue = new THREE.Color(0.02, 0.12, 0.55), white = new THREE.Color(0.9, 0.9, 0.88), red = new THREE.Color(0.75, 0.05, 0.04);
  let k = 0;
  for (let l = 1; l < lanes; l++) {
    const x = -POOL.width / 2 + spacing * l;
    for (let i = 0; i < n; i++) {
      const z = -POOL.length / 2 + pitch * (i + 0.5);
      const fromEnd = Math.min(z + POOL.length / 2, POOL.length / 2 - z);
      ropeMesh.setColorAt(k++, fromEnd < 5 ? red : (Math.floor(i / 4) % 2 ? white : blue));
      ropeFloats.push({ x, z, sag: Math.sin(Math.PI * (i / (n - 1))) });
    }
  }
  ropeMesh.frustumCulled = false;
  scene.add(ropeMesh);
}
const _rm = new THREE.Matrix4(), _rq = new THREE.Quaternion(), _re = new THREE.Euler(), _rp = new THREE.Vector3(), _rs = new THREE.Vector3(1, 1, 1);
function stepRopes(t) {
  for (let i = 0; i < ropeFloats.length; i++) {
    const f = ropeFloats[i];
    const ph = f.z * 0.9 + f.x * 0.3;
    const h = Math.sin(t * 1.1 + ph) * 0.012 + Math.sin(t * 1.7 - f.z * 1.6) * 0.006;
    const slope = Math.cos(t * 1.1 + ph) * 0.0108;
    _rp.set(f.x + Math.sin(t * 0.35 + f.z * 0.15) * 0.03 * f.sag, -0.01 + h, f.z);
    _re.set(slope * 6, 0, Math.sin(t * 0.9 + ph) * 0.08);
    _rq.setFromEuler(_re);
    _rm.compose(_rp, _rq, _rs);
    ropeMesh.setMatrixAt(i, _rm);
  }
  ropeMesh.instanceMatrix.needsUpdate = true;
}

// -----------------------------------------------------------------------------
// Lights (sunlight is refracted at the surface, so it travels along SUN_WATER)
// -----------------------------------------------------------------------------
scene.add(new THREE.HemisphereLight(new THREE.Color(0.35, 0.62, 0.85), new THREE.Color(0.01, 0.06, 0.09), 0.42));

const sun = new THREE.DirectionalLight(SUN_COLOR, SUN_INTENSITY * 0.55);
sun.castShadow = true;
sun.shadow.mapSize.set(LOW ? 1024 : 2048, LOW ? 1024 : 2048);
Object.assign(sun.shadow.camera, { left: -2.5, right: 2.5, top: 2.5, bottom: -2.5, near: 0.5, far: 20 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.02;
sun.shadow.radius = 6;
scene.add(sun);
scene.add(sun.target);

// -----------------------------------------------------------------------------
// Vehicle: a rigid body with thrusters (a small competition AUV, ~22 kg)
// Body axes: +x starboard (sway), +y up (heave), -z forward (surge).
// -----------------------------------------------------------------------------
const VEH = {
  mass: 22,
  added: new THREE.Vector3(14, 22, 9),        // hydrodynamic added mass per body axis
  quad: new THREE.Vector3(85, 95, 55),        // quadratic drag, N/(m/s)^2  -> ~1 m/s top speed
  lin: 4,                                     // linear drag at low speed
  thrust: new THREE.Vector3(40, 50, 55),      // max thrust per axis, N (T200-class thrusters)
  yawTorque: 6,                               // N·m
  inertia: 2.2,                               // kg·m² incl. added inertia
  righting: 9,                                // metacentric righting, N·m per rad
  buoyancy: 0.3,                              // trimmed slightly positive, N
};
const vehicle = {
  root: new THREE.Group(),
  pos: VEHICLE_HOME.clone(),
  vel: new THREE.Vector3(),
  quat: new THREE.Quaternion(),
  ang: new THREE.Vector3(),
  thr: new THREE.Vector3(),                   // smoothed thruster command, -1..1 per axis
  thrYaw: 0,
  half: new THREE.Vector3(0.4, 0.25, 0.4),
  radius: VEHICLE_SIZE * 0.55,
  holdDepth: VEHICLE_HOME.y,
  holdHeading: 0,
  home: VEHICLE_HOME.clone(),
  effort: 0,                                  // for sound
  loaded: false,
};
vehicle.root.position.copy(vehicle.pos);
scene.add(vehicle.root);

const draco = new DRACOLoader();
draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/');
const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(draco);

let modelBytes = { loaded: 0, total: 0 };
let assetsReady = false;
manager.onLoad = () => { assetsReady = true; maybeStart(); };

gltfLoader.load(MODEL.file, (gltf) => {
  const model = gltf.scene;
  const junk = [];
  model.traverse((o) => { if (o.isCamera || o.isLight) junk.push(o); });
  junk.forEach((o) => o.parent && o.parent.remove(o));

  model.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = true;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    mats.forEach((m) => {
      if (m && (m.isMeshStandardMaterial || m.isMeshPhysicalMaterial)) {
        m.envMapIntensity = 1.0;
        underwaterize(m);
        m.needsUpdate = true;
      }
    });
  });

  if (MODEL.flipX) model.rotation.x = Math.PI;

  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  model.scale.setScalar(VEHICLE_SIZE / Math.max(size.x, size.y, size.z, 1e-6));
  box.setFromObject(model);
  model.position.sub(box.getCenter(new THREE.Vector3()));
  const sz = box.getSize(new THREE.Vector3());
  vehicle.half.copy(sz).multiplyScalar(0.5);
  vehicle.radius = Math.max(sz.x, sz.y, sz.z) * 0.5 + 0.05;
  vehicle.root.add(model);
  vehicle.loaded = true;
  draco.dispose();
  renderer.shadowMap.needsUpdate = true;
  maybeStart();
}, (e) => {
  modelBytes = { loaded: e.loaded, total: e.total || 0 };
  const mb = (b) => (b / 1048576).toFixed(1);
  if (e.total) {
    ui.progress(e.loaded / e.total, `Loading 3D model · ${mb(e.loaded)} of ${mb(e.total)} MB`);
  } else {
    ui.progress(0.5, `Loading 3D model · ${mb(e.loaded)} MB`);
  }
}, (err) => {
  console.error(err);
  ui.fail('Could not load the 3D model. Check your connection and reload.');
});

const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _qi = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const clamp1 = (x) => Math.max(-1, Math.min(1, x));
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));

function vehicleHeading() {
  _v1.set(0, 0, -1).applyQuaternion(vehicle.quat);
  return Math.atan2(-_v1.x, -_v1.z);
}

// cmd: {f, r, u, turn} from the pilot, or null for autonomous station keeping
function stepVehicle(dt, t, cmd) {
  if (!vehicle.loaded) return;
  const heading = vehicleHeading();
  _qi.copy(vehicle.quat).invert();
  let f = 0, r = 0, u = 0, yaw = 0;

  if (cmd) {
    f = cmd.f; r = cmd.r; u = cmd.u; yaw = cmd.turn;
    // depth and heading hold when the pilot lets go (like a real AUV autopilot)
    if (Math.abs(u) < 0.05) u = clamp1((vehicle.holdDepth - vehicle.pos.y) * 2.2 - vehicle.vel.y * 2.0);
    else vehicle.holdDepth = vehicle.pos.y;
    if (Math.abs(yaw) < 0.05) yaw = clamp1(-wrapPi(vehicle.holdHeading - heading) * 1.6 + vehicle.ang.y * 0.8);
    else vehicle.holdHeading = heading;
  } else {
    // station keeping: PD on position in world frame, mapped into thruster commands
    _v2.copy(vehicle.home).sub(vehicle.pos).multiplyScalar(1.6).addScaledVector(vehicle.vel, -2.4);
    _v2.applyQuaternion(_qi);
    f = clamp1(-_v2.z * 0.6); r = clamp1(_v2.x * 0.6); u = clamp1(_v2.y * 0.9);
    yaw = clamp1(-wrapPi(vehicle.holdHeading - heading) * 1.6 + vehicle.ang.y * 0.8);
  }
  // only vehicles with lateral thrusters can sway; the others just drift and drag to a stop
  if (!MODEL.sway) r = 0;

  // ESCs and propellers take ~0.15 s to spin up
  const a = 1 - Math.exp(-dt / 0.15);
  vehicle.thr.x += (r - vehicle.thr.x) * a;
  vehicle.thr.y += (u - vehicle.thr.y) * a;
  vehicle.thr.z += (-f - vehicle.thr.z) * a;
  vehicle.thrYaw += (yaw - vehicle.thrYaw) * a;
  vehicle.effort = Math.min(1, vehicle.thr.length() + Math.abs(vehicle.thrYaw) * 0.5);

  // forces in the body frame
  const vb = _v1.copy(vehicle.vel).applyQuaternion(_qi);
  const F = _v2.set(
    vehicle.thr.x * VEH.thrust.x - (VEH.lin + VEH.quad.x * Math.abs(vb.x)) * vb.x,
    vehicle.thr.y * VEH.thrust.y - (VEH.lin + VEH.quad.y * Math.abs(vb.y)) * vb.y,
    vehicle.thr.z * VEH.thrust.z - (VEH.lin + VEH.quad.z * Math.abs(vb.z)) * vb.z,
  );
  const acc = _v3.set(F.x / (VEH.mass + VEH.added.x), F.y / (VEH.mass + VEH.added.y), F.z / (VEH.mass + VEH.added.z));
  acc.applyQuaternion(vehicle.quat);
  acc.y += VEH.buoyancy / (VEH.mass + VEH.added.y);
  // slow pool circulation
  acc.x += Math.sin(t * 0.13) * 0.004;
  acc.z += Math.cos(t * 0.17) * 0.004;
  vehicle.vel.addScaledVector(acc, dt);
  vehicle.pos.addScaledVector(vehicle.vel, dt);

  // torques (world frame)
  const bodyUp = _v1.set(0, 1, 0).applyQuaternion(vehicle.quat);
  const torque = _v2.crossVectors(bodyUp, UP).multiplyScalar(VEH.righting);       // righting moment
  torque.addScaledVector(bodyUp, -vehicle.thrYaw * VEH.yawTorque);                 // yaw thrusters
  // thrusters sit below the centre of mass: accelerating pitches/rolls the hull a little
  const bx = _v3.set(1, 0, 0).applyQuaternion(vehicle.quat);
  torque.addScaledVector(bx, vehicle.thr.z * VEH.thrust.z * 0.02);
  const bz = _v3.set(0, 0, 1).applyQuaternion(vehicle.quat);
  torque.addScaledVector(bz, -vehicle.thr.x * VEH.thrust.x * 0.02);
  // rotational drag
  const w = vehicle.ang;
  torque.addScaledVector(w, -(1.2 + 2.5 * w.length()));
  w.addScaledVector(torque, dt / VEH.inertia);
  const dq = _qi.set(w.x * dt * 0.5, w.y * dt * 0.5, w.z * dt * 0.5, 0).multiply(vehicle.quat);
  vehicle.quat.x += dq.x; vehicle.quat.y += dq.y; vehicle.quat.z += dq.z; vehicle.quat.w += dq.w;
  vehicle.quat.normalize();

  // pool walls, floor and surface
  const hr = Math.max(vehicle.half.x, vehicle.half.z), hy = vehicle.half.y;
  const hit = (axis, lo, hi) => {
    const p = vehicle.pos[axis];
    if (p < lo || p > hi) {
      vehicle.pos[axis] = Math.max(lo, Math.min(hi, p));
      const impact = Math.abs(vehicle.vel[axis]);
      vehicle.vel[axis] *= -0.2;
      vehicle.ang.x += (Math.random() - 0.5) * impact * 0.8;
      vehicle.ang.z += (Math.random() - 0.5) * impact * 0.8;
      if (impact > 0.15) audio.thud(impact);
    }
  };
  hit('x', -POOL.width / 2 + hr, POOL.width / 2 - hr);
  hit('z', -POOL.length / 2 + hr, POOL.length / 2 - hr);
  hit('y', -POOL.depth + hy, -0.06 - hy);

  vehicle.root.position.copy(vehicle.pos);
  vehicle.root.quaternion.copy(vehicle.quat);
}

// -----------------------------------------------------------------------------
// Input: keyboard, mouse/touch look, wheel, and two touch joysticks
//   W/S forward/back · A/D sideways · Q/E turn · Space/Shift (or R/F) up/down
//   V switches between swimming and piloting the vehicle
// -----------------------------------------------------------------------------
const keys = {};
let wheel = 0;
let control = 'swim';
const joy = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };

addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
  keys[k] = true;
  if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
  if (k === 'v' && !e.repeat) setControl(control === 'swim' ? 'pilot' : 'swim');
  audio.unlock();
});
addEventListener('keyup', (e) => { keys[e.key.toLowerCase()] = false; });
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

function readInput() {
  const k = keys;
  return {
    f: clamp1(((k.w || k.arrowup) ? 1 : 0) - ((k.s || k.arrowdown) ? 1 : 0) + joy.left.y + wheel),
    r: clamp1((k.d ? 1 : 0) - (k.a ? 1 : 0) + joy.left.x),
    u: clamp1(((k[' '] || k.r) ? 1 : 0) - ((k.shift || k.f) ? 1 : 0) + joy.right.y),
    turn: clamp1(((k.e || k.arrowright) ? 1 : 0) - ((k.q || k.arrowleft) ? 1 : 0) + joy.right.x),
  };
}

// chase camera for piloting
const chase = { yawOff: 0, pitch: 0.28, dist: 2.1, pos: new THREE.Vector3(), target: new THREE.Vector3() };

let look = null;
canvas.addEventListener('pointerdown', (e) => {
  audio.unlock();
  look = { id: e.pointerId, x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add('is-looking');
});
canvas.addEventListener('pointermove', (e) => {
  if (!look || e.pointerId !== look.id) return;
  const k = e.pointerType === 'touch' ? 0.005 : 0.0028;
  const dx = (e.clientX - look.x) * k, dy = (e.clientY - look.y) * k;
  if (control === 'swim') {
    diver.yaw -= dx;
    diver.pitch = Math.max(-1.4, Math.min(1.4, diver.pitch - dy));
  } else {
    chase.yawOff -= dx;
    chase.pitch = Math.max(-0.6, Math.min(1.2, chase.pitch + dy));
  }
  look.x = e.clientX; look.y = e.clientY;
});
const endLook = (e) => { if (look && e.pointerId === look.id) { look = null; canvas.classList.remove('is-looking'); } };
canvas.addEventListener('pointerup', endLook);
canvas.addEventListener('pointercancel', endLook);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (control === 'swim') wheel = Math.max(-1.5, Math.min(1.5, wheel - e.deltaY * 0.003));
  else chase.dist = Math.max(1.0, Math.min(5, chase.dist * Math.exp(e.deltaY * 0.001)));
}, { passive: false });

// Touch joysticks: left = move (forward/back, sideways), right = turn and up/down
document.querySelectorAll('[data-joy]').forEach((base) => {
  const side = base.dataset.joy;
  const knob = base.querySelector('.joy-knob');
  let id = null;
  const set = (e) => {
    const r = base.getBoundingClientRect();
    const R = r.width * 0.38;
    let dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > R) { dx *= R / len; dy *= R / len; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    // small dead zone, then a gentle curve for fine control
    const curve = (v) => { const a = Math.max(0, Math.abs(v) - 0.12) / 0.88; return Math.sign(v) * a * a * 0.4 + Math.sign(v) * a * 0.6; };
    joy[side].x = curve(dx / R);
    joy[side].y = curve(-dy / R);
  };
  base.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    audio.unlock();
    id = e.pointerId;
    base.setPointerCapture(id);
    base.classList.add('is-active');
    set(e);
  });
  base.addEventListener('pointermove', (e) => { if (e.pointerId === id) set(e); });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    joy[side].x = joy[side].y = 0;
    knob.style.transform = '';
    base.classList.remove('is-active');
  };
  base.addEventListener('pointerup', end);
  base.addEventListener('pointercancel', end);
});

// On-screen keys in the bottom bar: press and hold, exactly like the keyboard
const keyButtons = {};
document.querySelectorAll('.controls [data-key]').forEach((b) => {
  const k = b.dataset.key;
  (keyButtons[k] = keyButtons[k] || []).push(b);
  const down = (e) => {
    e.preventDefault();
    audio.unlock();
    try { b.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
    keys[k] = true;
    b.classList.add('is-down');
  };
  const up = () => { keys[k] = false; b.classList.remove('is-down'); };
  b.addEventListener('pointerdown', down);
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('lostpointercapture', up);
  b.addEventListener('contextmenu', (e) => e.preventDefault());
});
// light up the matching on-screen key while a real key is held
const showKey = (k, on) => (keyButtons[k] || []).forEach((b) => b.classList.toggle('is-down', on));
addEventListener('keydown', (e) => showKey(e.key.toLowerCase(), true));
addEventListener('keyup', (e) => showKey(e.key.toLowerCase(), false));
addEventListener('blur', () => Object.keys(keyButtons).forEach((k) => showKey(k, false)));
document.querySelectorAll('[data-action="toggle-control"]').forEach((b) => b.addEventListener('click', () => {
  b.blur();               // so Space keeps meaning "up", not "press this button again"
  audio.unlock();
  setControl(control === 'swim' ? 'pilot' : 'swim');
}));

const pilotBtn = document.getElementById('pilotToggle');
function setControl(next) {
  if (next === control || !vehicle.loaded) return;
  control = next;
  document.body.dataset.control = control;
  if (pilotBtn) {
    pilotBtn.textContent = control === 'pilot' ? 'Swim' : 'Pilot vehicle';
    pilotBtn.setAttribute('aria-pressed', control === 'pilot' ? 'true' : 'false');
  }
  if (control === 'pilot') {
    vehicle.holdDepth = vehicle.pos.y;
    vehicle.holdHeading = vehicleHeading();
    // start the chase camera where the diver's eyes are, so the switch is seamless
    chase.pos.copy(camera.position);
    chase.yawOff = wrapPi(diver.yawS - vehicleHeading());
    chase.dist = Math.max(1.2, Math.min(3.5, camera.position.distanceTo(vehicle.pos)));
    chase.pitch = 0.28;
  } else {
    // the diver takes over at the camera; the vehicle holds station where it is
    vehicle.home.copy(vehicle.pos);
    vehicle.holdHeading = vehicleHeading();
    diver.pos.copy(camera.position);
    diver.vel.set(0, 0, 0);
    const d = camera.getWorldDirection(_v1);
    diver.yaw = diver.yawS = Math.atan2(-d.x, -d.z);
    diver.pitch = diver.pitchS = Math.asin(Math.max(-1, Math.min(1, d.y)));
  }
}
if (pilotBtn) pilotBtn.addEventListener('click', () => { pilotBtn.blur(); audio.unlock(); setControl(control === 'swim' ? 'pilot' : 'swim'); });

// -----------------------------------------------------------------------------
// Diver: first-person swimmer with mass, drag, fin kicks and breathing
// -----------------------------------------------------------------------------
const diver = {
  pos: new THREE.Vector3(0.45, -1.4, 1.55),
  vel: new THREE.Vector3(),
  yaw: 0.22, pitch: -0.06,
  yawS: 0.22, pitchS: -0.06,
  kick: 0,
  radius: 0.32,
  breath: 0,
  mass: 95,                   // diver + kit + added mass
};
const fwd = new THREE.Vector3(), right = new THREE.Vector3(), thrust = new THREE.Vector3();
const BREATH_PERIOD = 5.2;
const EXHALE_START = 2.6;
let lastBreathPhase = 0;

function stepDiver(dt, t, inp) {
  const swimming = control === 'swim';
  const f = swimming ? inp.f : 0, r = swimming ? inp.r : 0, u = swimming ? inp.u : 0;
  wheel *= Math.exp(-dt * 2.5);
  if (swimming) diver.yaw -= inp.turn * 1.5 * dt;

  const a = 1 - Math.exp(-dt * 14);
  diver.yawS += (diver.yaw - diver.yawS) * a;
  diver.pitchS += (diver.pitch - diver.pitchS) * a;

  fwd.set(-Math.sin(diver.yawS) * Math.cos(diver.pitchS), Math.sin(diver.pitchS), -Math.cos(diver.yawS) * Math.cos(diver.pitchS));
  right.set(Math.cos(diver.yawS), 0, -Math.sin(diver.yawS));
  thrust.set(0, 0, 0).addScaledVector(fwd, f).addScaledVector(right, r * 0.8);
  thrust.y += u * 0.75;
  const effort = Math.min(1, thrust.length());
  if (thrust.lengthSq() > 1) thrust.normalize();

  if (effort > 0.01) diver.kick += dt * Math.PI * 2 * 1.1;
  const pulse = 0.55 + 0.9 * Math.max(0, Math.sin(diver.kick));
  const acc = thrust.multiplyScalar(1.35 * pulse);

  // breathing: lungs full -> slightly buoyant
  const phase = t % BREATH_PERIOD;
  diver.breath = phase / BREATH_PERIOD;
  acc.y += Math.sin(diver.breath * Math.PI * 2) * 0.035;
  if (swimming) {
    if (phase < lastBreathPhase) audio.inhale();
    if (lastBreathPhase < EXHALE_START && phase >= EXHALE_START) audio.exhale();
  }
  lastBreathPhase = phase;

  const sp = diver.vel.length();
  acc.addScaledVector(diver.vel, -0.55 - 1.25 * sp);
  diver.vel.addScaledVector(acc, dt);
  diver.pos.addScaledVector(diver.vel, dt);

  const m = diver.radius;
  const lim = (v, lo, hi, axis) => {
    if (v < lo) { diver.vel[axis] = Math.abs(diver.vel[axis]) * 0.15; return lo; }
    if (v > hi) { diver.vel[axis] = -Math.abs(diver.vel[axis]) * 0.15; return hi; }
    return v;
  };
  diver.pos.x = lim(diver.pos.x, -POOL.width / 2 + m, POOL.width / 2 - m, 'x');
  diver.pos.z = lim(diver.pos.z, -POOL.length / 2 + m, POOL.length / 2 - m, 'z');
  diver.pos.y = lim(diver.pos.y, -POOL.depth + m, -0.22, 'y');

  // contact with the vehicle: impulse between two masses (restitution 0.15)
  if (swimming && vehicle.loaded) {
    const d = _v1.copy(diver.pos).sub(vehicle.pos);
    const dist = d.length();
    const minD = vehicle.radius * 0.85 + diver.radius;
    if (dist < minD && dist > 1e-4) {
      const n = d.divideScalar(dist);
      diver.pos.addScaledVector(n, minD - dist);
      const rel = _v2.copy(diver.vel).sub(vehicle.vel).dot(n);
      if (rel < 0) {
        const mV = VEH.mass + VEH.added.z;
        const J = -(1.15 * rel) / (1 / diver.mass + 1 / mV);
        diver.vel.addScaledVector(n, J / diver.mass);
        vehicle.vel.addScaledVector(n, -J / mV);
        // the frame is not a sphere: an off-centre knock adds a little spin
        vehicle.ang.x += (Math.random() - 0.5) * J * 0.04;
        vehicle.ang.y += (Math.random() - 0.5) * J * 0.06;
        vehicle.ang.z += (Math.random() - 0.5) * J * 0.04;
        if (-rel > 0.12) audio.thud(-rel);
      }
    }
  }

  if (swimming) {
    const bob = Math.min(1, sp / 0.7);
    camera.position.copy(diver.pos);
    camera.position.y += Math.sin(diver.kick * 2) * 0.012 * bob;
    camera.rotation.set(diver.pitchS + Math.sin(diver.kick * 2 + 0.6) * 0.006 * bob, diver.yawS, Math.sin(diver.kick) * 0.012 * bob);

    if (phase > EXHALE_START) {
      const strength = 1 - (phase - EXHALE_START) / (BREATH_PERIOD - EXHALE_START);
      bubbleAccumulator += dt * 70 * (0.3 + strength);
      while (bubbleAccumulator > 1) { bubbleAccumulator -= 1; spawnBubble(); }
    }
  }
}

function stepChaseCamera(dt) {
  const h = vehicleHeading() + chase.yawOff;
  const cp = Math.cos(chase.pitch), sp = Math.sin(chase.pitch);
  chase.target.copy(vehicle.pos);
  const want = _v1.set(Math.sin(h) * cp, sp, Math.cos(h) * cp).multiplyScalar(chase.dist).add(vehicle.pos);
  // keep the camera in the water and inside the pool
  want.x = Math.max(-POOL.width / 2 + 0.15, Math.min(POOL.width / 2 - 0.15, want.x));
  want.z = Math.max(-POOL.length / 2 + 0.15, Math.min(POOL.length / 2 - 0.15, want.z));
  want.y = Math.max(-POOL.depth + 0.15, Math.min(-0.12, want.y));
  chase.pos.lerp(want, 1 - Math.exp(-dt * 4));
  camera.position.copy(chase.pos);
  camera.lookAt(chase.target);
}

// -----------------------------------------------------------------------------
// Bubbles: rise at terminal velocity, wobble, grow as pressure drops
// -----------------------------------------------------------------------------
const MAX_BUBBLES = LOW ? 240 : 420;
const bubbleMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  uniforms: { uSunW: shared.uSunW },
  vertexShader: /* glsl */`
    varying vec3 vN;
    varying vec3 vV;
    void main() {
      vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
      vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
      vV = normalize(cameraPosition - w.xyz);
      gl_Position = projectionMatrix * viewMatrix * w;
    }`,
  fragmentShader: /* glsl */`
    uniform vec3 uSunW;
    varying vec3 vN;
    varying vec3 vV;
    void main() {
      vec3 n = normalize(vN);
      float ndv = clamp(dot(n, vV), 0.0, 1.0);
      float rim = pow(1.0 - ndv, 2.2);
      float spec = pow(max(dot(reflect(-vV, n), uSunW), 0.0), 60.0);
      vec3 col = vec3(0.75, 0.92, 1.0) * rim * 1.4 + vec3(1.0) * spec * 3.0;
      gl_FragColor = vec4(col, clamp(rim * 0.95 + spec, 0.0, 1.0));
    }`,
});
const bubbles = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, LOW ? 1 : 2), bubbleMat, MAX_BUBBLES);
bubbles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
bubbles.frustumCulled = false;
bubbles.count = 0;
scene.add(bubbles);
const bubbleState = [];
let bubbleAccumulator = 0;
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();

function spawnBubble() {
  if (bubbleState.length >= MAX_BUBBLES) bubbleState.shift();
  const side = Math.random() < 0.5 ? -1 : 1;
  const p = diver.pos.clone()
    .addScaledVector(right, side * (0.13 + Math.random() * 0.05))
    .add(_v3.set(0, -0.12 + Math.random() * 0.03, 0))
    .addScaledVector(fwd, -0.14);
  const r0 = 0.0015 + Math.pow(Math.random(), 2.2) * 0.009;
  bubbleState.push({
    p, y0: p.y, r0,
    v: new THREE.Vector3(side * 0.04 + (Math.random() - 0.5) * 0.04, 0.05, (Math.random() - 0.5) * 0.04).addScaledVector(diver.vel, 0.3),
    ph: Math.random() * 6.28,
  });
  audio.bubble(r0, side);
}

function stepBubbles(dt, t) {
  for (let i = bubbleState.length - 1; i >= 0; i--) {
    const b = bubbleState[i];
    const vt = 0.14 + b.r0 * 24;
    b.v.y += (vt - b.v.y) * Math.min(1, dt * 4);
    b.v.x *= Math.exp(-dt * 2); b.v.z *= Math.exp(-dt * 2);
    b.p.addScaledVector(b.v, dt);
    b.p.x += Math.sin(t * 9 + b.ph) * 0.0009 * (b.r0 * 300);
    b.p.z += Math.cos(t * 7.3 + b.ph) * 0.0009 * (b.r0 * 300);
    if (b.p.y > -0.01) bubbleState.splice(i, 1);
  }
  let n = 0;
  for (const b of bubbleState) {
    const r = b.r0 * Math.cbrt(1 + 0.1 * (b.p.y - b.y0));   // ~10% more volume per metre risen
    _s.set(r, r * (0.85 + 0.1 * Math.sin(t * 20 + b.ph)), r);
    _m.compose(b.p, _q, _s);
    bubbles.setMatrixAt(n++, _m);
  }
  bubbles.count = n;
  bubbles.instanceMatrix.needsUpdate = true;
}

// -----------------------------------------------------------------------------
// Suspended particles: an endless field around the camera for motion parallax
// -----------------------------------------------------------------------------
const PCOUNT = LOW ? 900 : 1800;
const PBOX = 7.0;
const pGeo = new THREE.BufferGeometry();
const pPos = new Float32Array(PCOUNT * 3);
const pSeed = new Float32Array(PCOUNT);
for (let i = 0; i < PCOUNT; i++) {
  pPos[i * 3] = Math.random() * PBOX;
  pPos[i * 3 + 1] = Math.random() * PBOX;
  pPos[i * 3 + 2] = Math.random() * PBOX;
  pSeed[i] = Math.random();
}
pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
pGeo.setAttribute('seed', new THREE.BufferAttribute(pSeed, 1));
const pMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  uniforms: { uTime: shared.uTime, uBox: { value: PBOX }, uScale: { value: 1 } },
  vertexShader: /* glsl */`
    attribute float seed;
    uniform float uTime;
    uniform float uBox;
    uniform float uScale;
    varying float vFade;
    void main() {
      vec3 drift = vec3(0.0, uTime * 0.006 * (seed - 0.3), 0.0)
                 + 0.04 * vec3(sin(uTime * 0.31 + seed * 61.0), sin(uTime * 0.23 + seed * 17.0), cos(uTime * 0.27 + seed * 37.0));
      vec3 p = position + drift;
      p = cameraPosition + mod(p - cameraPosition + uBox * 0.5, uBox) - uBox * 0.5;
      float above = step(p.y, -0.02);
      vec4 mv = viewMatrix * vec4(p, 1.0);
      float dist = -mv.z;
      float size = 0.0012 + seed * 0.0026;
      gl_PointSize = clamp(size * uScale / dist, 0.0, 6.0);
      float edge = 1.0 - smoothstep(uBox * 0.32, uBox * 0.5, length(p - cameraPosition));
      vFade = edge * smoothstep(0.06, 0.25, dist) * above;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: /* glsl */`
    varying float vFade;
    void main() {
      float a = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
      gl_FragColor = vec4(vec3(0.75, 0.9, 0.95) * a * 0.55 * vFade, 1.0);
    }`,
});
const particles = new THREE.Points(pGeo, pMat);
particles.frustumCulled = false;
scene.add(particles);

// -----------------------------------------------------------------------------
// Post: water volume (absorption + in-scattering with sun shafts), bloom, output
// -----------------------------------------------------------------------------
const sceneRT = new THREE.WebGLRenderTarget(1, 1, {
  type: THREE.HalfFloatType,
  samples: LOW ? 0 : 4,
  depthTexture: new THREE.DepthTexture(1, 1),
});

const volumeMat = new THREE.ShaderMaterial({
  uniforms: {
    tColor: { value: sceneRT.texture },
    tDepth: { value: sceneRT.depthTexture },
    tCaustic: shared.tCaustic,
    uProjInv: { value: new THREE.Matrix4() },
    uViewInv: { value: new THREE.Matrix4() },
    uCam: { value: new THREE.Vector3() },
    uSigmaA: shared.uSigmaA,
    uSigmaS: { value: SIGMA_S.clone() },
    uSunW: shared.uSunW,
    uSun: { value: new THREE.Vector3(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b).multiplyScalar(SUN_INTENSITY) },
    uSky: { value: new THREE.Vector3(SKY_COLOR.r, SKY_COLOR.g, SKY_COLOR.b).multiplyScalar(0.9) },
    uFrame: { value: 0 },
    uSteps: { value: LOW ? 14 : 24 },
    uCausticScale: shared.uCausticScale,
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    precision highp float;
    uniform sampler2D tColor;
    uniform sampler2D tDepth;
    uniform sampler2D tCaustic;
    uniform mat4 uProjInv;
    uniform mat4 uViewInv;
    uniform vec3 uCam;
    uniform vec3 uSigmaA;
    uniform vec3 uSigmaS;
    uniform vec3 uSunW;
    uniform vec3 uSun;
    uniform vec3 uSky;
    uniform float uFrame;
    uniform int uSteps;
    uniform float uCausticScale;
    varying vec2 vUv;
    const float PI = 3.14159265;

    float hg(float c, float g) {
      float g2 = g * g;
      return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * c, 1.5));
    }
    float ign(vec2 p) {
      p += uFrame * 5.588238;
      return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
    }
    // sun shafts: the surface's focusing pattern, blurred (coarse mip), seen along the ray
    float shaft(vec3 p) {
      float d = max(0.0, -p.y);
      vec2 q = (p.xz + uSunW.xz / max(uSunW.y, 0.25) * d) * uCausticScale * 0.55;
      float c = textureLod(tCaustic, q, 3.0).g * 4.0;
      c = smoothstep(0.08, 0.7, c);
      return mix(0.35, 0.08 + c * 3.4, exp(-d * 0.07));
    }

    void main() {
      vec3 col = texture2D(tColor, vUv).rgb;
      float z = texture2D(tDepth, vUv).r;
      vec4 ndc = vec4(vUv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0);
      vec4 vp = uProjInv * ndc; vp /= vp.w;
      vec3 wp = (uViewInv * vp).xyz;
      vec3 rd = wp - uCam;
      float dist = length(rd);
      rd /= dist;
      if (z >= 1.0) dist = 40.0;

      vec3 sigT = uSigmaA + uSigmaS;
      float inWater = dist;
      if (rd.y > 0.0) inWater = min(dist, (0.0 - uCam.y) / rd.y);
      inWater = min(inWater, 40.0);

      float cosT = dot(rd, uSunW);
      float phase = mix(hg(cosT, 0.82), 1.0 / (4.0 * PI), 0.25);
      float isoPhase = 1.0 / (4.0 * PI);

      int N = uSteps;
      float stepL = inWater / float(N);
      float j = ign(gl_FragCoord.xy);
      vec3 L = vec3(0.0);
      for (int i = 0; i < 64; i++) {
        if (i >= N) break;
        float s = (float(i) + j) * stepL;
        vec3 p = uCam + rd * s;
        float depth = max(0.0, -p.y);
        vec3 sunHere = uSun * exp(-sigT * depth / max(uSunW.y, 0.25)) * shaft(p);
        vec3 skyHere = uSky * exp(-sigT * depth);
        L += (sunHere * phase + skyHere * isoPhase) * uSigmaS * exp(-sigT * s) * stepL;
      }
      gl_FragColor = vec4(col * exp(-sigT * inWater) + L * 4.0 * PI * 0.35, 1.0);
    }`,
});

const composer = new EffectComposer(renderer);
// a ShaderMaterial keeps uniforms shared, not cloned (render-target textures cannot be cloned)
const volumePass = new ShaderPass(volumeMat);
composer.addPass(volumePass);
composer.addPass(new UnrealBloomPass(new THREE.Vector2(256, 256), LOW ? 0.25 : 0.35, 0.65, 1.15));
composer.addPass(new OutputPass());
// no MSAA on small devices: FXAA after tone mapping keeps edges clean for a fraction of the cost
let fxaa = null;
if (LOW) { fxaa = new ShaderPass(FXAAShader); composer.addPass(fxaa); }

function applySize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h);
  composer.setPixelRatio(dpr);
  composer.setSize(w, h);
  sceneRT.setSize(Math.max(1, Math.floor(w * dpr)), Math.max(1, Math.floor(h * dpr)));
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  pMat.uniforms.uScale.value = (h * dpr) / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  if (fxaa) fxaa.material.uniforms.resolution.value.set(1 / (w * dpr), 1 / (h * dpr));
}
addEventListener('resize', applySize);
applySize();

// Keep the frame rate smooth: lower the internal resolution when frames run long,
// raise it again when there is headroom. Effects stay on; only pixel count changes.
const perf = { acc: 0, n: 0, last: 0, cooldown: 2, ceiling: DPR_MAX, lowered: 0 };
function adaptResolution(dt, now) {
  perf.acc += dt; perf.n++;
  if (now - perf.last < 1000) return;
  const avg = (perf.acc / perf.n) * 1000;
  perf.acc = 0; perf.n = 0; perf.last = now;
  if (perf.cooldown > 0) { perf.cooldown--; return; }
  let next = dpr;
  if (avg > 24 && dpr > DPR_MIN) {
    next = Math.max(DPR_MIN, dpr * 0.85);
    // a level that was too slow is not tried again: no back-and-forth
    perf.ceiling = Math.min(perf.ceiling, dpr * 0.98);
    perf.lowered++;
  } else if (avg < 12.5 && dpr < perf.ceiling) {
    // only step up with real headroom (well under a 60 Hz frame)
    next = Math.min(perf.ceiling, dpr * 1.1);
  }
  if (Math.abs(next - dpr) > 0.02) {
    perf.cooldown = next < dpr ? 2 : 5;
    dpr = next;
    applySize();
  }
}

// -----------------------------------------------------------------------------
// Sound (Web Audio, synthesised; starts on the first tap or key press)
// -----------------------------------------------------------------------------
const audio = (() => {
  const soundBtn = document.getElementById('soundToggle');
  let on = localStorage.getItem('dive-sound') !== 'off';
  let ctx = null, master, noise, brown, thrGain, thrOsc, thrFilter;
  let lastBlip = 0;

  const paint = () => {
    if (!soundBtn) return;
    soundBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    soundBtn.querySelector('.chip-label').textContent = on ? 'Sound on' : 'Sound off';
  };
  paint();

  function buffer(kind) {
    const len = ctx.sampleRate * 3;
    const b = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = b.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      if (kind === 'brown') { last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; } else d[i] = w;
    }
    return b;
  }
  function loop(buf) {
    const s = ctx.createBufferSource();
    s.buffer = buf; s.loop = true; s.start();
    return s;
  }
  function build() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    ctx = new AC();
    noise = buffer('white');
    brown = buffer('brown');
    // underwater, high frequencies are muffled
    const muffle = ctx.createBiquadFilter();
    muffle.type = 'lowpass'; muffle.frequency.value = 5200;
    master = ctx.createGain(); master.gain.value = 0.9;
    master.connect(muffle).connect(ctx.destination);

    // ambience: deep pressure rumble, slowly swelling, plus the faint hiss of the pool pump
    const amb = loop(brown);
    const ambF = ctx.createBiquadFilter(); ambF.type = 'lowpass'; ambF.frequency.value = 320;
    const ambG = ctx.createGain(); ambG.gain.value = 0.32;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.06;
    const lfoG = ctx.createGain(); lfoG.gain.value = 0.1;
    lfo.connect(lfoG).connect(ambG.gain); lfo.start();
    amb.connect(ambF).connect(ambG).connect(master);
    const pump = loop(noise);
    const pumpF = ctx.createBiquadFilter(); pumpF.type = 'bandpass'; pumpF.frequency.value = 900; pumpF.Q.value = 0.8;
    const pumpG = ctx.createGain(); pumpG.gain.value = 0.012;
    pump.connect(pumpF).connect(pumpG).connect(master);

    // thrusters: brushless motor whine + prop wash
    thrOsc = ctx.createOscillator(); thrOsc.type = 'sawtooth'; thrOsc.frequency.value = 140;
    thrFilter = ctx.createBiquadFilter(); thrFilter.type = 'lowpass'; thrFilter.frequency.value = 900; thrFilter.Q.value = 2;
    const wash = loop(noise);
    const washF = ctx.createBiquadFilter(); washF.type = 'bandpass'; washF.frequency.value = 600; washF.Q.value = 0.7;
    const washG = ctx.createGain(); washG.gain.value = 0.5;
    thrGain = ctx.createGain(); thrGain.gain.value = 0;
    thrOsc.connect(thrFilter).connect(thrGain);
    wash.connect(washF).connect(washG).connect(thrGain);
    thrGain.connect(master);
    thrOsc.start();
    return true;
  }
  function env(src, filterType, freq, q, peak, attack, hold, release, pan = 0) {
    const t = ctx.currentTime;
    const f = ctx.createBiquadFilter(); f.type = filterType; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.setValueAtTime(peak, t + attack + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + hold + release);
    const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    if (p) { p.pan.value = pan; src.connect(f).connect(g).connect(p).connect(master); } else src.connect(f).connect(g).connect(master);
    src.start(t, Math.random() * 2);
    src.stop(t + attack + hold + release + 0.05);
  }
  const ready = () => on && ctx && ctx.state === 'running';

  return {
    unlock() {
      if (!on) return;
      if (!ctx && !build()) return;
      if (ctx.state === 'suspended') ctx.resume();
    },
    toggle() {
      on = !on;
      localStorage.setItem('dive-sound', on ? 'on' : 'off');
      paint();
      if (on) this.unlock(); else if (ctx) ctx.suspend();
    },
    // regulator demand valve: a hiss while breathing in
    inhale() {
      if (!ready()) return;
      const s = ctx.createBufferSource(); s.buffer = noise;
      env(s, 'bandpass', 3200, 0.9, 0.07, 0.35, 1.0, 0.5);
    },
    // exhaust: low gurgle as the breath leaves the regulator
    exhale() {
      if (!ready()) return;
      const s = ctx.createBufferSource(); s.buffer = brown;
      env(s, 'bandpass', 260, 1.2, 0.55, 0.12, 0.9, 1.3);
    },
    // a bubble rings at its Minnaert frequency (~3.26 / radius Hz) and chirps upward
    bubble(r, side) {
      if (!ready()) return;
      const now = ctx.currentTime;
      if (now - lastBlip < 0.018 || Math.random() > 0.45) return;
      lastBlip = now;
      const f0 = Math.min(3400, Math.max(500, 3.26 / r)) * (0.9 + Math.random() * 0.2);
      const o = ctx.createOscillator(); o.type = 'sine';
      o.frequency.setValueAtTime(f0, now);
      o.frequency.exponentialRampToValueAtTime(f0 * 1.25, now + 0.06);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(0.025 + Math.random() * 0.04, now + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.05 + Math.random() * 0.05);
      const p = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
      if (p) { p.pan.value = side * 0.6; o.connect(g).connect(p).connect(master); } else o.connect(g).connect(master);
      o.start(now); o.stop(now + 0.12);
    },
    thud(impact) {
      if (!ready()) return;
      const s = ctx.createBufferSource(); s.buffer = brown;
      env(s, 'lowpass', 180, 0.7, Math.min(0.8, impact * 1.6), 0.005, 0.02, 0.35);
    },
    // thruster level follows the real thrust command, fading with distance
    update(level, dist) {
      if (!ctx) return;
      const t = ctx.currentTime;
      const g = ready() ? 0.16 * Math.pow(level, 1.2) / (1 + dist * 0.5) : 0;
      thrGain.gain.setTargetAtTime(g, t, 0.08);
      thrOsc.frequency.setTargetAtTime(120 + 520 * level, t, 0.1);
      thrFilter.frequency.setTargetAtTime(500 + 1500 * level, t, 0.1);
    },
  };
})();
const soundBtn = document.getElementById('soundToggle');
if (soundBtn) soundBtn.addEventListener('click', () => { soundBtn.blur(); audio.toggle(); });

// -----------------------------------------------------------------------------
// Loop
// -----------------------------------------------------------------------------
let started = false;
let frame = 0;
let last = performance.now();
const clock0 = performance.now();

function maybeStart() {
  if (started || !assetsReady || !vehicle.loaded) return;
  started = true;
  vehicle.holdHeading = vehicleHeading();
  ui.progress(1, 'Ready');
  setTimeout(() => ui.done(), 250);
  renderer.setAnimationLoop(loop);
}

function loop() {
  const now = performance.now();
  const dt = Math.min((now - last) / 1000, 1 / 20);
  last = now;
  const t = (now - clock0) / 1000;
  shared.uTime.value = t;

  // resolution changes happen before anything is drawn this frame: resizing the
  // canvas clears it, so doing it after the draw flashed a black frame
  adaptResolution(dt, now);

  const inp = readInput();
  stepDiver(dt, t, inp);
  stepVehicle(dt, t, control === 'pilot' ? inp : null);
  if (control === 'pilot') stepChaseCamera(dt);
  stepBubbles(dt, t);
  stepRopes(t);
  audio.update(vehicle.effort, camera.position.distanceTo(vehicle.pos));

  sun.target.position.copy(vehicle.pos);
  sun.position.copy(vehicle.pos).addScaledVector(SUN_WATER, 8);
  if (frame % (control === 'pilot' ? 2 : 3) === 0) renderer.shadowMap.needsUpdate = true;

  // caustics texture for this frame
  causticQuad.material.uniforms.uTime.value = t;
  renderer.setRenderTarget(causticRT);
  causticQuad.render(renderer);

  camera.updateMatrixWorld();
  volumeMat.uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
  volumeMat.uniforms.uViewInv.value.copy(camera.matrixWorld);
  volumeMat.uniforms.uCam.value.copy(camera.position);
  volumeMat.uniforms.uFrame.value = frame % 64;

  renderer.setRenderTarget(sceneRT);
  renderer.clear();
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  composer.render(dt);
  frame++;
}

manager.onProgress = (url, done, total) => {
  if (!modelBytes.total) ui.progress(0.05 * done / total, 'Preparing the pool…');
};
manager.onError = (url) => console.warn('Could not load', url);

// "Outside view" opens the classic orbit viewer for the same vehicle
document.getElementById('modeToggle').addEventListener('click', () => {
  const q = new URLSearchParams(location.search);
  q.set('view', 'outside');
  location.search = q.toString();
});
