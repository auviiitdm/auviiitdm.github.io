// =============================================================================
// AUV IIITDM: underwater dive viewer
// Physically based underwater rendering in a full-size competition pool.
//
// Units are metres. Water surface at y = 0, pool floor at y = -POOL.depth.
//
// Realism, in short:
//  - Wavelength-dependent absorption (red fades ~10x faster than blue) and
//    single scattering with a forward-peaked phase function, ray-marched per
//    pixel: depth haze and sun shafts (god rays) come from the same physics.
//  - Caustics traced from the surface along the refracted sun direction onto
//    every surface (tiles, lane lines, vehicle), with slight dispersion.
//  - Surface seen from below: Snell's window to the real sky (HDRI), total
//    internal reflection outside it, Fresnel, animated normal maps.
//  - Physics: diver with mass, quadratic water drag, fin-kick rhythm and
//    breathing buoyancy; exhaled bubbles that wobble and grow as they rise;
//    vehicle as a rigid body holding station and self-righting, reacting to
//    bumps.
// Textures and sky: Poly Haven (CC0). Water normal map: three.js examples (MIT).
// =============================================================================

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

// -----------------------------------------------------------------------------
// Settings
// -----------------------------------------------------------------------------
const COARSE = window.matchMedia('(pointer: coarse)').matches;
const LOW = COARSE || (navigator.hardwareConcurrency || 8) <= 4;

const POOL = { width: 16, length: 25, depth: 3.0, rim: 0.35 };     // metres
const VEHICLE_SIZE = 0.8;                                           // longest side, metres
const VEHICLE_HOME = new THREE.Vector3(0, -1.55, 0);

// Pool water optics (per metre). Absorption: pure-water-like, red >> green > blue.
const SIGMA_A = new THREE.Vector3(0.32, 0.058, 0.034);
const SIGMA_S = new THREE.Vector3(0.032, 0.034, 0.036);            // mild scattering: ~25 m visibility
const IOR_WATER = 1.333;

// Sun (direction towards the sun, in air) and its refracted direction under water
const SUN_AIR = new THREE.Vector3(0.32, 0.82, -0.47).normalize();
const SUN_WATER = (() => {
  // refract the incoming ray (-SUN_AIR) through the flat surface, then flip to point back up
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

const MODELS = {
  moses: { file: 'moses.glb', name: 'AUV Moses', flipX: true },
  nebula: { file: 'nebula.glb', name: 'AUV Nebula' },
  marco: { file: 'Marco.glb', name: 'AUV Marco' },
};
const modelKey = (new URLSearchParams(location.search).get('model') || 'nebula').toLowerCase();
const MODEL = MODELS[modelKey] || MODELS.nebula;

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
  ui.fail('Your browser cannot run this 3D view (WebGL 2 is needed). Try the classic view.');
  throw e;
}
const DPR = Math.min(window.devicePixelRatio || 1, LOW ? 1.25 : 1.6);
renderer.setPixelRatio(DPR);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(64, window.innerWidth / window.innerHeight, 0.03, 60);

// -----------------------------------------------------------------------------
// Shared GLSL: tileable water caustics (after the well-known shadertoy pattern)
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

const shared = {
  uTime: { value: 0 },
  uSunW: { value: SUN_WATER.clone() },
  uSigmaA: { value: SIGMA_A.clone() },
  uCausticScale: { value: 1 / 1.1 },        // one caustic cell ~1.1 m at the surface
  uCausticStrength: { value: 2.4 },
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
        uniform float uTime;
        uniform vec3 uSunW;
        uniform vec3 uSigmaA;
        uniform float uCausticScale;
        uniform float uCausticStrength;
        ${CAUSTIC_GLSL}`)
      .replace('#include <opaque_fragment>', `
        {
          float depthBelow = max(0.0, -vUwPos.y);
          // light reaching this point has already crossed depthBelow / cos metres of water
          vec3 down = exp(-uSigmaA * depthBelow / max(uSunW.y, 0.25));
          // trace back up to the surface along the refracted sun ray
          vec2 proj = (vUwPos.xz + uSunW.xz / max(uSunW.y, 0.25) * depthBelow) * uCausticScale;
          float t = uTime * 0.55;
          vec3 c = vec3(causticAt(proj, t), causticAt(proj + 0.006, t), causticAt(proj + 0.012, t));
          // caustics blur out with depth
          float sharp = clamp(1.15 - depthBelow * 0.16, 0.4, 1.0);
          c = mix(vec3(0.18), c, sharp);
          float ndl = max(dot(normalize(vUwNormal), uSunW), 0.0);
          outgoingLight = outgoingLight * mix(vec3(1.0), down, 0.85);
          outgoingLight += diffuseColor.rgb * c * ndl * down * uCausticStrength;
        }
        #include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => 'underwater-v1';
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
  t.anisotropy = Math.min(8, maxAniso);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const tilesDiff = tex('env/tiles_diff.webp', true);
const tilesNor = tex('env/tiles_nor.webp', false);
const tilesArm = tex('env/tiles_arm.webp', false);
const waterNormals = tex('env/water_normals.webp', false);

let skyTex = null;
const pmrem = new THREE.PMREMGenerator(renderer);
new RGBELoader(manager).load('env/pool_1k.hdr', (hdr) => {
  hdr.mapping = THREE.EquirectangularReflectionMapping;
  skyTex = hdr;
  scene.environment = pmrem.fromEquirectangular(hdr).texture;
  scene.environmentIntensity = 0.28;   // reflections under water are dim and blue
  surfaceMat.uniforms.tSky.value = hdr;
});

// -----------------------------------------------------------------------------
// Pool
// -----------------------------------------------------------------------------
const pool = new THREE.Group();
scene.add(pool);

function tileMaterial(repeatX, repeatY) {
  const m = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.78, 0.92, 1.0),     // pale pool-tile tint over the ceramic texture
    map: tilesDiff.clone(),
    normalMap: tilesNor.clone(),
    roughnessMap: tilesArm.clone(),
    aoMap: tilesArm.clone(),
    aoMapIntensity: 0.8,
    roughness: 1.0,
    metalness: 0.0,
    normalScale: new THREE.Vector2(0.9, 0.9),
  });
  for (const t of [m.map, m.normalMap, m.roughnessMap, m.aoMap]) {
    t.repeat.set(repeatX, repeatY);
    t.needsUpdate = true;
  }
  return underwaterize(m);
}

const TILE_METRES = 1.0; // one texture repeat covers ~1 m of small mosaic tiles
const wallH = POOL.depth + POOL.rim;

// floor
{
  const g = new THREE.PlaneGeometry(POOL.width, POOL.length);
  const m = new THREE.Mesh(g, tileMaterial(POOL.width / TILE_METRES, POOL.length / TILE_METRES));
  m.rotation.x = -Math.PI / 2;
  m.position.y = -POOL.depth;
  m.receiveShadow = true;
  pool.add(m);
}
// walls (facing inwards)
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
  const laneW = 2.5;
  const lanes = Math.round(POOL.width / laneW);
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
      // end-wall target: vertical line + crossbar 0.3 m below the surface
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
    uSkyIntensity: { value: 0.85 },
    uDeep: { value: new THREE.Color(0.012, 0.085, 0.11) },
    uSigmaA: shared.uSigmaA,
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
    uniform vec3 uSigmaA;
    varying vec3 vWorld;

    vec3 waterNormal(vec2 p) {
      vec2 a = p / 5.0 + vec2(uTime * 0.018, uTime * 0.011);
      vec2 b = p / 1.7 + vec2(-uTime * 0.021, uTime * 0.026);
      vec2 c = p / 0.6 + vec2(uTime * 0.035, -uTime * 0.017);
      vec3 n = (texture2D(tNormal, a).rgb * 2.0 - 1.0) * 1.0
             + (texture2D(tNormal, b).rgb * 2.0 - 1.0) * 0.6
             + (texture2D(tNormal, c).rgb * 2.0 - 1.0) * 0.25;
      // texture is tangent space (z up); surface lies in xz with y up
      return normalize(vec3(n.x * 0.32, n.z, n.y * 0.32));
    }

    void main() {
      vec3 V = normalize(vWorld - cameraPosition);
      vec3 N = waterNormal(vWorld.xz);
      vec3 col;
      if (cameraPosition.y < 0.0) {
        // looking up from inside the water
        vec3 Nd = -N;
        vec3 R = refract(V, Nd, ${IOR_WATER.toFixed(3)});
        float cosi = clamp(dot(-V, Nd), 0.0, 1.0);
        // total internal reflection outside Snell's window: mirror of the deep water
        vec3 mirror = uDeep * (0.55 + 0.45 * cosi);
        if (dot(R, R) < 1e-5) {
          col = mirror;
        } else {
          float cost = clamp(dot(R, N), 0.0, 1.0);
          // Fresnel (Schlick) for the water->air interface, using the larger angle
          float F = 0.02 + 0.98 * pow(1.0 - cost, 5.0);
          vec3 sky = texture2D(tSky, equirectUv(R)).rgb * uSkyIntensity;
          // sun seen through the window
          sky += vec3(1.0, 0.95, 0.85) * pow(max(dot(R, uSunAir), 0.0), 900.0) * 60.0;
          col = mix(sky, mirror, F);
        }
      } else {
        col = texture2D(tSky, equirectUv(reflect(V, N))).rgb;
      }
      gl_FragColor = vec4(col, 1.0);
    }`,
});
{
  const g = new THREE.PlaneGeometry(POOL.width, POOL.length, 1, 1);
  const surface = new THREE.Mesh(g, surfaceMat);
  surface.rotation.x = -Math.PI / 2;
  surface.position.y = 0;
  scene.add(surface);
}


// -----------------------------------------------------------------------------
// Lane ropes: floats strung between the end walls, riding the surface
// (blue/white, red for the last 5 m at each end, as in competition pools)
// -----------------------------------------------------------------------------
const ropeFloats = [];
{
  const lanes = 6;
  const spacing = POOL.width / lanes;
  const pitch = 0.12;                                  // float every 12 cm
  const n = Math.floor(POOL.length / pitch);
  const geo = new THREE.CylinderGeometry(0.055, 0.055, 0.1, 14, 1);
  geo.rotateX(Math.PI / 2);
  const mat = underwaterize(new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.0 }));
  const count = (lanes - 1) * n;
  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.castShadow = true;
  const blue = new THREE.Color(0.02, 0.12, 0.55), white = new THREE.Color(0.9, 0.9, 0.88), red = new THREE.Color(0.75, 0.05, 0.04);
  let k = 0;
  for (let l = 1; l < lanes; l++) {
    const x = -POOL.width / 2 + spacing * l;
    for (let i = 0; i < n; i++) {
      const z = -POOL.length / 2 + pitch * (i + 0.5);
      const fromEnd = Math.min(z + POOL.length / 2, POOL.length / 2 - z);
      const col = fromEnd < 5 ? red : (Math.floor(i / 4) % 2 ? white : blue);
      mesh.setColorAt(k, col);
      ropeFloats.push({ x, z, sag: Math.sin(Math.PI * (i / (n - 1))) });
      k++;
    }
  }
  mesh.frustumCulled = false;
  scene.add(mesh);
  ropeFloats.mesh = mesh;
}
const _rm = new THREE.Matrix4(), _rq = new THREE.Quaternion(), _re = new THREE.Euler(), _rp = new THREE.Vector3(), _rs = new THREE.Vector3(1, 1, 1);
function stepRopes(t) {
  // long, slow surface swell; floats sit half submerged and roll with the slope
  const m = ropeFloats.mesh;
  for (let i = 0; i < ropeFloats.length; i++) {
    const f = ropeFloats[i];
    const ph = f.z * 0.9 + f.x * 0.3;
    const h = Math.sin(t * 1.1 + ph) * 0.012 + Math.sin(t * 1.7 - f.z * 1.6) * 0.006;
    const slope = Math.cos(t * 1.1 + ph) * 0.012 * 0.9;
    _rp.set(f.x + Math.sin(t * 0.35 + f.z * 0.15) * 0.03 * f.sag, -0.01 + h, f.z);
    _re.set(slope * 6, 0, Math.sin(t * 0.9 + ph) * 0.08);
    _rq.setFromEuler(_re);
    _rm.compose(_rp, _rq, _rs);
    m.setMatrixAt(i, _rm);
  }
  m.instanceMatrix.needsUpdate = true;
}

// -----------------------------------------------------------------------------
// Lights (sunlight is refracted at the surface, so it travels along SUN_WATER)
// -----------------------------------------------------------------------------
const hemi = new THREE.HemisphereLight(SKY_COLOR, new THREE.Color(0.03, 0.16, 0.2), 0.75);
scene.add(hemi);

const sun = new THREE.DirectionalLight(SUN_COLOR, SUN_INTENSITY * 0.55);
sun.castShadow = true;
sun.shadow.mapSize.set(LOW ? 1024 : 2048, LOW ? 1024 : 2048);
sun.shadow.camera.left = -2.5;
sun.shadow.camera.right = 2.5;
sun.shadow.camera.top = 2.5;
sun.shadow.camera.bottom = -2.5;
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 20;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.02;
sun.shadow.radius = 6;
scene.add(sun);
scene.add(sun.target);

// -----------------------------------------------------------------------------
// Vehicle: rigid body that holds station and rights itself
// -----------------------------------------------------------------------------
const vehicle = {
  root: new THREE.Group(),
  pos: VEHICLE_HOME.clone(),
  vel: new THREE.Vector3(),
  quat: new THREE.Quaternion(),
  ang: new THREE.Vector3(),
  radius: VEHICLE_SIZE * 0.55,
  loaded: false,
};
vehicle.root.position.copy(vehicle.pos);
scene.add(vehicle.root);

const draco = new DRACOLoader();
draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/');
const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(draco);
gltfLoader.setMeshoptDecoder(MeshoptDecoder);

let modelBytes = { loaded: 0, total: 0 };
let assetsReady = false;
manager.onLoad = () => { assetsReady = true; maybeStart(); };

gltfLoader.load(MODEL.file, (gltf) => {
  const model = gltf.scene;
  // drop embedded cameras/lights from the CAD export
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

  // scale to real size and centre on the rigid body's origin
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const s = VEHICLE_SIZE / Math.max(size.x, size.y, size.z, 1e-6);
  model.scale.setScalar(s);
  box.setFromObject(model);
  const c = box.getCenter(new THREE.Vector3());
  model.position.sub(c);
  const sz = box.getSize(new THREE.Vector3());
  vehicle.radius = Math.max(sz.x, sz.y, sz.z) * 0.5 + 0.05;
  vehicle.root.add(model);
  vehicle.loaded = true;
  renderer.shadowMap.needsUpdate = true;
  maybeStart();
}, (e) => {
  modelBytes = { loaded: e.loaded, total: e.total || 0 };
  const mb = (b) => (b / 1048576).toFixed(0);
  if (e.total) {
    ui.progress(e.loaded / e.total, `Loading ${MODEL.name}… ${Math.round(e.loaded / e.total * 100)}% (${mb(e.loaded)} / ${mb(e.total)} MB)`);
  } else {
    ui.progress(0.5, `Loading ${MODEL.name}… ${mb(e.loaded)} MB`);
  }
}, (err) => {
  console.error(err);
  ui.fail('Could not load the 3D model. Check your connection and reload.');
});

function stepVehicle(dt, t) {
  if (!vehicle.loaded) return;
  // station keeping (PD towards home) + slow low-frequency current
  const current = new THREE.Vector3(Math.sin(t * 0.13) * 0.012, Math.sin(t * 0.21 + 1.3) * 0.008, Math.cos(t * 0.17) * 0.012);
  const toHome = VEHICLE_HOME.clone().add(current).sub(vehicle.pos);
  const acc = toHome.multiplyScalar(0.55).addScaledVector(vehicle.vel, -1.1);
  // quadratic drag
  acc.addScaledVector(vehicle.vel, -2.0 * vehicle.vel.length());
  vehicle.vel.addScaledVector(acc, dt);
  vehicle.pos.addScaledVector(vehicle.vel, dt);

  // self-righting (buoyancy above mass) and yaw hold, with angular drag
  const qInv = vehicle.quat.clone().invert();
  const err = new THREE.Quaternion().copy(qInv);
  if (err.w < 0) { err.x *= -1; err.y *= -1; err.z *= -1; err.w *= -1; }
  const torque = new THREE.Vector3(err.x, err.y, err.z).multiplyScalar(2.0 * 1.6);
  torque.addScaledVector(vehicle.ang, -1.4);
  vehicle.ang.addScaledVector(torque, dt);
  const w = vehicle.ang;
  const dq = new THREE.Quaternion(w.x * dt * 0.5, w.y * dt * 0.5, w.z * dt * 0.5, 0).multiply(vehicle.quat);
  vehicle.quat.x += dq.x; vehicle.quat.y += dq.y; vehicle.quat.z += dq.z; vehicle.quat.w += dq.w;
  vehicle.quat.normalize();

  vehicle.root.position.copy(vehicle.pos);
  vehicle.root.quaternion.copy(vehicle.quat);
}

// -----------------------------------------------------------------------------
// Diver: first-person swimmer with mass, drag, fin kicks and breathing
// -----------------------------------------------------------------------------
const diver = {
  pos: new THREE.Vector3(0.45, -1.4, 1.55),
  vel: new THREE.Vector3(),
  yaw: 0.22, pitch: -0.06,
  yawS: 0.22, pitchS: -0.06,         // smoothed head orientation
  kick: 0,
  radius: 0.32,
  breath: 0,
};
const keys = {};
const touch = { f: 0, u: 0 };
let wheel = 0;

addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  keys[k] = true;
  if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
});
addEventListener('keyup', (e) => { keys[e.key.toLowerCase()] = false; });
addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

let look = null;
canvas.addEventListener('pointerdown', (e) => {
  look = { id: e.pointerId, x: e.clientX, y: e.clientY };
  canvas.setPointerCapture(e.pointerId);
  canvas.classList.add('is-looking');
});
canvas.addEventListener('pointermove', (e) => {
  if (!look || e.pointerId !== look.id) return;
  const k = e.pointerType === 'touch' ? 0.005 : 0.0028;
  diver.yaw -= (e.clientX - look.x) * k;
  diver.pitch = Math.max(-1.4, Math.min(1.4, diver.pitch - (e.clientY - look.y) * k));
  look.x = e.clientX; look.y = e.clientY;
});
const endLook = (e) => { if (look && e.pointerId === look.id) { look = null; canvas.classList.remove('is-looking'); } };
canvas.addEventListener('pointerup', endLook);
canvas.addEventListener('pointercancel', endLook);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  wheel = Math.max(-1.5, Math.min(1.5, wheel - e.deltaY * 0.003));
}, { passive: false });
document.querySelectorAll('[data-swim]').forEach((b) => {
  const [axis, dir] = b.dataset.swim.split(':');
  const on = (e) => { e.preventDefault(); touch[axis] = Number(dir); b.classList.add('is-pressed'); };
  const off = () => { touch[axis] = 0; b.classList.remove('is-pressed'); };
  b.addEventListener('pointerdown', on);
  b.addEventListener('pointerup', off);
  b.addEventListener('pointercancel', off);
  b.addEventListener('pointerleave', off);
});

const fwd = new THREE.Vector3(), right = new THREE.Vector3(), thrust = new THREE.Vector3();
const BREATH_PERIOD = 5.2;            // seconds per breath
const EXHALE_START = 2.6;             // exhale during the second half

function stepDiver(dt, t) {
  const f = ((keys.w || keys.arrowup) ? 1 : 0) - ((keys.s || keys.arrowdown) ? 1 : 0) + touch.f + wheel;
  const r = ((keys.d || keys.arrowright) ? 1 : 0) - ((keys.a || keys.arrowleft) ? 1 : 0);
  const u = ((keys[' '] || keys.e) ? 1 : 0) - ((keys.shift || keys.q || keys.c) ? 1 : 0) + touch.u;
  wheel *= Math.exp(-dt * 2.5);

  // smoothed head turn: a real head has inertia
  const a = 1 - Math.exp(-dt * 14);
  diver.yawS += (diver.yaw - diver.yawS) * a;
  diver.pitchS += (diver.pitch - diver.pitchS) * a;

  fwd.set(-Math.sin(diver.yawS) * Math.cos(diver.pitchS), Math.sin(diver.pitchS), -Math.cos(diver.yawS) * Math.cos(diver.pitchS));
  right.set(Math.cos(diver.yawS), 0, -Math.sin(diver.yawS));
  thrust.set(0, 0, 0).addScaledVector(fwd, f).addScaledVector(right, r * 0.6);
  thrust.y += u * 0.7;
  const effort = Math.min(1, thrust.length());
  if (thrust.lengthSq() > 1) thrust.normalize();

  // fin kicks: thrust comes in pulses (~1.1 Hz flutter kick)
  if (effort > 0.01) diver.kick += dt * Math.PI * 2 * 1.1;
  const pulse = 0.55 + 0.9 * Math.max(0, Math.sin(diver.kick));
  const ACCEL = 1.35;                                 // m/s² at full effort
  const acc = thrust.multiplyScalar(ACCEL * pulse);

  // breathing buoyancy: lungs full -> slightly buoyant
  diver.breath = (t % BREATH_PERIOD) / BREATH_PERIOD;
  acc.y += Math.sin(diver.breath * Math.PI * 2) * 0.035;

  // water drag: linear + quadratic
  const sp = diver.vel.length();
  acc.addScaledVector(diver.vel, -0.55 - 1.25 * sp);
  diver.vel.addScaledVector(acc, dt);
  diver.pos.addScaledVector(diver.vel, dt);

  // pool walls, floor, and keep the head under the surface
  const m = diver.radius;
  const lim = (v, lo, hi, axis) => {
    if (v < lo) { diver.vel[axis] = Math.abs(diver.vel[axis]) * 0.15; return lo; }
    if (v > hi) { diver.vel[axis] = -Math.abs(diver.vel[axis]) * 0.15; return hi; }
    return v;
  };
  diver.pos.x = lim(diver.pos.x, -POOL.width / 2 + m, POOL.width / 2 - m, 'x');
  diver.pos.z = lim(diver.pos.z, -POOL.length / 2 + m, POOL.length / 2 - m, 'z');
  diver.pos.y = lim(diver.pos.y, -POOL.depth + m, -0.22, 'y');

  // contact with the vehicle: momentum exchange (diver is far heavier)
  if (vehicle.loaded) {
    const d = diver.pos.clone().sub(vehicle.pos);
    const dist = d.length();
    const minD = vehicle.radius + diver.radius;
    if (dist < minD && dist > 1e-4) {
      const n = d.divideScalar(dist);
      diver.pos.addScaledVector(n, minD - dist);
      const rel = diver.vel.clone().sub(vehicle.vel).dot(n);
      if (rel < 0) {
        const J = -rel * 1.4;
        vehicle.vel.addScaledVector(n, -J * 0.85);
        diver.vel.addScaledVector(n, J * 0.15);
        // off-centre push makes it rotate
        const lever = new THREE.Vector3().crossVectors(n.clone().negate(), new THREE.Vector3(0, 1, 0));
        vehicle.ang.addScaledVector(lever, J * 0.9);
        vehicle.ang.x += (Math.random() - 0.5) * J * 0.6;
      }
    }
  }

  // camera: head bob from kicking, tiny breathing rise
  const bob = Math.min(1, sp / 0.7);
  camera.position.copy(diver.pos);
  camera.position.y += Math.sin(diver.kick * 2) * 0.012 * bob;
  camera.rotation.order = 'YXZ';
  camera.rotation.set(diver.pitchS + Math.sin(diver.kick * 2 + 0.6) * 0.006 * bob, diver.yawS, Math.sin(diver.kick) * 0.012 * bob);

  // exhaled bubbles
  if (diver.breath * BREATH_PERIOD > EXHALE_START) {
    const strength = 1 - (diver.breath * BREATH_PERIOD - EXHALE_START) / (BREATH_PERIOD - EXHALE_START);
    bubbleAccumulator += dt * 70 * (0.3 + strength);
    while (bubbleAccumulator > 1) {
      bubbleAccumulator -= 1;
      spawnBubble();
    }
  }
}

// -----------------------------------------------------------------------------
// Bubbles: rise at terminal velocity, wobble, grow as pressure drops
// -----------------------------------------------------------------------------
const MAX_BUBBLES = 420;
const bubbleGeo = new THREE.IcosahedronGeometry(1, 2);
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
      // air bubble in water: total internal reflection makes the rim bright, centre clear
      float rim = pow(1.0 - ndv, 2.2);
      float spec = pow(max(dot(reflect(-vV, n), uSunW), 0.0), 60.0);
      vec3 col = vec3(0.75, 0.92, 1.0) * rim * 1.4 + vec3(1.0) * spec * 3.0;
      float alpha = clamp(rim * 0.95 + spec, 0.0, 1.0);
      gl_FragColor = vec4(col, alpha);
    }`,
});
const bubbles = new THREE.InstancedMesh(bubbleGeo, bubbleMat, MAX_BUBBLES);
bubbles.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
bubbles.frustumCulled = false;
bubbles.count = 0;
scene.add(bubbles);
const bubbleState = [];
let bubbleAccumulator = 0;
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();

function spawnBubble() {
  if (bubbleState.length >= MAX_BUBBLES) bubbleState.shift();
  // regulator exhaust sits below the mouth, venting to both cheeks
  const side = Math.random() < 0.5 ? -1 : 1;
  const p = diver.pos.clone()
    .addScaledVector(right, side * (0.13 + Math.random() * 0.05))
    .add(new THREE.Vector3(0, -0.12 + Math.random() * 0.03, 0))
    .addScaledVector(fwd, -0.14);
  const r0 = 0.0015 + Math.pow(Math.random(), 2.2) * 0.009;
  bubbleState.push({
    p, y0: p.y, r0,
    v: new THREE.Vector3(side * 0.04 + (Math.random() - 0.5) * 0.04, 0.05, (Math.random() - 0.5) * 0.04).add(diver.vel.clone().multiplyScalar(0.3)),
    ph: Math.random() * 6.28,
  });
}

function stepBubbles(dt, t) {
  let n = 0;
  for (let i = bubbleState.length - 1; i >= 0; i--) {
    const b = bubbleState[i];
    // bigger bubbles rise faster (roughly 0.15-0.35 m/s for mm-scale bubbles)
    const vt = 0.14 + b.r0 * 24;
    b.v.y += (vt - b.v.y) * Math.min(1, dt * 4);
    b.v.x *= Math.exp(-dt * 2); b.v.z *= Math.exp(-dt * 2);
    b.p.addScaledVector(b.v, dt);
    // zig-zag wobble of rising bubbles
    b.p.x += Math.sin(t * 9 + b.ph) * 0.0009 * (b.r0 * 300);
    b.p.z += Math.cos(t * 7.3 + b.ph) * 0.0009 * (b.r0 * 300);
    if (b.p.y > -0.01) { bubbleState.splice(i, 1); continue; }
  }
  for (const b of bubbleState) {
    // pressure: ~10% volume increase per metre of ascent -> radius ~ cube root
    const grow = Math.cbrt(1 + 0.1 * (b.p.y - b.y0));
    const r = b.r0 * grow;
    _s.set(r, r * (0.85 + 0.1 * Math.sin(t * 20 + b.ph)), r);   // slight flattening as it rises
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
  uniforms: {
    uTime: shared.uTime,
    uBox: { value: PBOX },
    uScale: { value: 1 },
    uSunW: shared.uSunW,
  },
  vertexShader: /* glsl */`
    attribute float seed;
    uniform float uTime;
    uniform float uBox;
    uniform float uScale;
    varying float vFade;
    void main() {
      vec3 drift = vec3(0.0, uTime * 0.006 * (seed - 0.3), 0.0)
                 + 0.04 * vec3(sin(uTime * 0.31 + seed * 61.0), sin(uTime * 0.23 + seed * 17.0), cos(uTime * 0.27 + seed * 37.0));
      // wrap the box around the camera so particles are everywhere you swim
      vec3 p = position + drift;
      p = cameraPosition + mod(p - cameraPosition + uBox * 0.5, uBox) - uBox * 0.5;
      float above = step(p.y, -0.02);
      vec4 mv = viewMatrix * vec4(p, 1.0);
      float dist = -mv.z;
      float size = (0.0012 + seed * 0.0026);              // 1-4 mm specks
      gl_PointSize = clamp(size * uScale / dist, 0.0, 6.0);
      // fade at the edges of the wrap box and very close to the lens
      float edge = 1.0 - smoothstep(uBox * 0.32, uBox * 0.5, length(p - cameraPosition));
      vFade = edge * smoothstep(0.06, 0.25, dist) * above;
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: /* glsl */`
    varying float vFade;
    void main() {
      vec2 c = gl_PointCoord - 0.5;
      float d = length(c);
      float a = smoothstep(0.5, 0.0, d);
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

const VolumeShader = {
  uniforms: {
    tColor: { value: sceneRT.texture },
    tDepth: { value: sceneRT.depthTexture },
    uProjInv: { value: new THREE.Matrix4() },
    uViewInv: { value: new THREE.Matrix4() },
    uCam: { value: new THREE.Vector3() },
    uSigmaA: shared.uSigmaA,
    uSigmaS: { value: SIGMA_S.clone() },
    uSunW: shared.uSunW,
    uSun: { value: new THREE.Vector3(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b).multiplyScalar(SUN_INTENSITY) },
    uSky: { value: new THREE.Vector3(SKY_COLOR.r, SKY_COLOR.g, SKY_COLOR.b).multiplyScalar(0.9) },
    uTime: shared.uTime,
    uFrame: { value: 0 },
    uSteps: { value: LOW ? 14 : 28 },
    uCausticScale: shared.uCausticScale,
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */`
    precision highp float;
    uniform sampler2D tColor;
    uniform sampler2D tDepth;
    uniform mat4 uProjInv;
    uniform mat4 uViewInv;
    uniform vec3 uCam;
    uniform vec3 uSigmaA;
    uniform vec3 uSigmaS;
    uniform vec3 uSunW;
    uniform vec3 uSun;
    uniform vec3 uSky;
    uniform float uTime;
    uniform float uFrame;
    uniform int uSteps;
    uniform float uCausticScale;
    varying vec2 vUv;
    ${CAUSTIC_GLSL}
    const float PI = 3.14159265;

    float hg(float c, float g) {
      float g2 = g * g;
      return (1.0 - g2) / (4.0 * PI * pow(1.0 + g2 - 2.0 * g * c, 1.5));
    }
    // interleaved gradient noise: decorrelated per pixel and per frame (no banding)
    float ign(vec2 p) {
      p += uFrame * 5.588238;
      return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
    }
    // soft, low-frequency light pattern: what the sun shafts are made of
    float shaft(vec3 p) {
      float d = max(0.0, -p.y);
      vec2 q = (p.xz + uSunW.xz / max(uSunW.y, 0.25) * d) * uCausticScale * 0.55;
      float c = causticAt(q, uTime * 0.4);
      return mix(0.55, 0.35 + c * 2.2, exp(-d * 0.12));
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
      // in-water path from the camera; if the ray leaves the water (through the surface) stop there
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
        vec3 Ti = exp(-sigT * s);
        L += (sunHere * phase + skyHere * isoPhase) * uSigmaS * Ti * stepL;
      }
      vec3 T = exp(-sigT * inWater);
      gl_FragColor = vec4(col * T + L * 4.0 * PI * 0.35, 1.0);
    }`,
};

const composer = new EffectComposer(renderer);
// pass a ShaderMaterial so uniforms are shared, not cloned (render-target textures cannot be cloned)
const volumePass = new ShaderPass(new THREE.ShaderMaterial(VolumeShader));
composer.addPass(volumePass);
const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), LOW ? 0.25 : 0.35, 0.65, 1.15);
composer.addPass(bloom);
composer.addPass(new OutputPass());

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h);
  composer.setSize(w, h);
  sceneRT.setSize(Math.floor(w * DPR), Math.floor(h * DPR));
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  pMat.uniforms.uScale.value = (h * DPR) / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
}
addEventListener('resize', resize);
resize();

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

  stepDiver(dt, t);
  stepVehicle(dt, t);
  stepBubbles(dt, t);
  stepRopes(t);

  // sun follows the vehicle so its shadow stays sharp where it matters
  sun.target.position.copy(vehicle.pos);
  sun.position.copy(vehicle.pos).addScaledVector(SUN_WATER, 8);
  if (frame % 3 === 0) renderer.shadowMap.needsUpdate = true;

  camera.updateMatrixWorld();
  volumePass.uniforms.uProjInv.value.copy(camera.projectionMatrixInverse);
  volumePass.uniforms.uViewInv.value.copy(camera.matrixWorld);
  volumePass.uniforms.uCam.value.copy(camera.position);
  volumePass.uniforms.uFrame.value = frame % 64;

  renderer.setRenderTarget(sceneRT);
  renderer.clear();
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  composer.render(dt);
  frame++;
}

// Overall progress while textures + model download (model dominates)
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
