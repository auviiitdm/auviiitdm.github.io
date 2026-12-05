// =============================================================================
// AUV IIITDM: outside view (classic WebGL Water, after Evan Wallace)
//
// Pool interior: x, z in [-1, 1], floor at y = -1, water at y = 0, rim at y = 1/6.
// The water surface is simulated (height field), lit with real refraction and
// caustics. The vehicle is rendered off-screen first so the water shader can
// show it through the moving surface (refracted, tinted), and it casts a soft
// shadow on the pool. Drive it with the same keys as the dive view.
// =============================================================================

const canvas = document.getElementById('canvas');
let width = window.innerWidth;
let height = window.innerHeight;

const black = new THREE.Color('black');
// A competition pool in proportion with the dive view (25 x 16 m, 3 m deep):
// 1 unit ~ 5 m. Width along x, length along z.
const POOL = { hx: 1.6, hz: 2.5, depth: 0.6, rim: 0.06, tile: 0.8 };
const RIM_Y = POOL.rim;                   // top of the pool walls
const VEHICLE_LEN = 0.25;                 // longest side, pool units (~1.2 m)
const SIM = { w: 128, h: Math.round(128 * POOL.hz / POOL.hx) };   // square texels
const POOL_DEFINES = [
  '#define POOL_HX ' + POOL.hx.toFixed(4),
  '#define POOL_HZ ' + POOL.hz.toFixed(4),
  '#define POOL_DEPTH ' + POOL.depth.toFixed(4),
  '#define POOL_RIM ' + POOL.rim.toFixed(4),
  '#define TILE_SIZE ' + POOL.tile.toFixed(4),
].join('\n') + '\n';
const LIGHT = [0.7559289460184544, 0.7559289460184544, -0.3779644730092272];
const lightVec = new THREE.Vector3(LIGHT[0], LIGHT[1], LIGHT[2]).normalize();

function loadFile(filename) {
  return new Promise((resolve, reject) => {
    const url = filename.endsWith('.glsl') ? filename + '?v=42' : filename;
    new THREE.FileLoader().load(url, resolve, undefined, reject);
  });
}

const loadUI = (() => {
  const box = document.getElementById('loader');
  const bar = document.getElementById('loaderBar');
  const text = document.getElementById('loaderText');
  const mb = (b) => (b / 1048576).toFixed(1);
  return {
    progress(loaded, total) {
      if (!box) return;
      if (total > 0) {
        const p = Math.min(100, loaded / total * 100);
        bar.style.width = p.toFixed(1) + '%';
        text.textContent = 'Loading 3D model · ' + mb(loaded) + ' of ' + mb(total) + ' MB';
      } else {
        text.textContent = 'Loading 3D model · ' + mb(loaded) + ' MB';
      }
    },
    done() { if (box) box.classList.add('is-done'); },
    fail() { if (text) text.textContent = 'Could not load the 3D model. Check your connection and reload.'; },
  };
})();

loadFile('shaders/utils.glsl').then((utils) => {
  THREE.ShaderChunk['utils'] = POOL_DEFINES + utils;

  // ---------------------------------------------------------------------------
  // Renderer, camera, orbit controls (limited so the view never flips or dives
  // under the pool)
  // ---------------------------------------------------------------------------
  const camera = new THREE.PerspectiveCamera(50, width / height, 0.01, 120);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  const PR = Math.min(window.devicePixelRatio || 1, 1.5);
  renderer.setPixelRatio(PR);
  renderer.setSize(width, height);
  renderer.autoClear = false;
  renderer.outputEncoding = THREE.sRGBEncoding;

  camera.position.set(1.5, 1.55, 3.1);      // near the vehicle, the pool stretching away behind it
  // tall (portrait) screens: step back so the whole pool fits across
  if (width / height < 1) camera.position.multiplyScalar(Math.min(1.75, Math.pow(height / width, 0.7)));
  const controls = new THREE.OrbitControls(camera, canvas);
  controls.target.set(0, -0.25, 0.6);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.enableKeys = false;            // keys drive the vehicle, not the camera
  controls.minDistance = 0.6;              // close enough to see the vehicle's details
  controls.maxDistance = 12;
  controls.minPolarAngle = 0.05;
  controls.maxPolarAngle = 1.22;          // stay above the deck
  controls.rotateSpeed = 0.6;
  controls.zoomSpeed = 1.2;
  controls.update();

  // ---------------------------------------------------------------------------
  // Textures
  // ---------------------------------------------------------------------------
  const textureCube = new THREE.CubeTextureLoader().load([
    'xpos.jpg', 'xneg.jpg', 'ypos.jpg', 'ypos.jpg', 'zpos.jpg', 'zneg.jpg',
  ]);
  const tiles = new THREE.TextureLoader().load('tiles.jpg');
  tiles.wrapS = tiles.wrapT = THREE.RepeatWrapping;

  // shared with the vehicle (shadow on the pool) and the water (refraction)
  const botUniforms = {
    botPos: { value: new THREE.Vector3(0, -0.5, 0) },
    botRadius: { value: 0.0 },
  };

  // ---------------------------------------------------------------------------
  // Water height-field simulation
  // ---------------------------------------------------------------------------
  class WaterSimulation {
    constructor() {
      this._camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0, 2000);
      this._geometry = new THREE.PlaneBufferGeometry(2, 2);
      this._textureA = new THREE.WebGLRenderTarget(SIM.w, SIM.h, { type: THREE.FloatType });
      this._textureB = new THREE.WebGLRenderTarget(SIM.w, SIM.h, { type: THREE.FloatType });
      this.texture = this._textureA;
      this.loaded = Promise.all([
        loadFile('shaders/simulation/vertex.glsl'),
        loadFile('shaders/simulation/drop_fragment.glsl'),
        loadFile('shaders/simulation/normal_fragment.glsl'),
        loadFile('shaders/simulation/update_fragment.glsl'),
      ]).then(([vs, dropFs, normalFs, updateFs]) => {
        const mk = (fs, uniforms) => new THREE.Mesh(this._geometry, new THREE.RawShaderMaterial({ uniforms, vertexShader: vs, fragmentShader: fs }));
        this._dropMesh = mk(dropFs, { center: { value: [0, 0] }, radius: { value: 0 }, strength: { value: 0 }, texture: { value: null }, poolHalf: { value: [POOL.hx, POOL.hz] } });
        this._normalMesh = mk(normalFs, { delta: { value: [1 / SIM.w, 1 / SIM.h] }, texture: { value: null } });
        this._updateMesh = mk(updateFs, { delta: { value: [1 / SIM.w, 1 / SIM.h] }, texture: { value: null } });
      });
    }
    // x, z and radius in pool units
    addDrop(x, y, radius, strength) {
      if (!this._dropMesh) return;
      const u = this._dropMesh.material.uniforms;
      u.center.value = [x, y];
      u.radius.value = radius;
      u.strength.value = strength;
      this._render(this._dropMesh);
    }
    stepSimulation() { this._render(this._updateMesh); }
    updateNormals() { this._render(this._normalMesh); }
    _render(mesh) {
      const oldTexture = this.texture;
      const newTexture = this.texture === this._textureA ? this._textureB : this._textureA;
      mesh.material.uniforms.texture.value = oldTexture.texture;
      renderer.setRenderTarget(newTexture);
      renderer.render(mesh, this._camera);
      this.texture = newTexture;
    }
  }

  class Caustics {
    constructor(lightFrontGeometry) {
      this._camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0, 2000);
      this._geometry = lightFrontGeometry;
      // covers the whole floor at the same detail as before per unit of pool
      this.texture = new THREE.WebGLRenderTarget(Math.round(512 * POOL.hx), Math.round(512 * POOL.hz), { type: THREE.UnsignedByteType });
      this.loaded = Promise.all([
        loadFile('shaders/caustics/vertex.glsl'),
        loadFile('shaders/caustics/fragment.glsl'),
      ]).then(([vertexShader, fragmentShader]) => {
        this._causticMesh = new THREE.Mesh(this._geometry, new THREE.RawShaderMaterial({
          uniforms: { light: { value: LIGHT }, water: { value: null } },
          vertexShader, fragmentShader,
        }));
      });
    }
    update(waterTexture) {
      this._causticMesh.material.uniforms.water.value = waterTexture;
      renderer.setRenderTarget(this.texture);
      renderer.setClearColor(black, 0);
      renderer.clear();
      renderer.render(this._causticMesh, this._camera);
    }
  }

  // The vehicle, rendered alone each frame; the water shader samples it along
  // each refracted ray so it is seen through the surface, not pasted on top.
  const botRT = new THREE.WebGLRenderTarget(Math.floor(width * PR), Math.floor(height * PR));
  botRT.texture.encoding = THREE.sRGBEncoding;   // same display values as the pool shaders

  class Water {
    constructor() {
      this.geometry = new THREE.PlaneBufferGeometry(2, 2, SIM.w, SIM.h);
      this.loaded = Promise.all([
        loadFile('shaders/water/vertex.glsl'),
        loadFile('shaders/water/fragment.glsl'),
      ]).then(([vertexShader, fragmentShader]) => {
        this.material = new THREE.RawShaderMaterial({
          uniforms: Object.assign({
            light: { value: LIGHT },
            tiles: { value: tiles },
            sky: { value: textureCube },
            water: { value: null },
            causticTex: { value: null },
            underwater: { value: false },
            botTex: { value: botRT.texture },
            hasBot: { value: 0 },
          }, botUniforms),
          vertexShader, fragmentShader,
        });
        this.mesh = new THREE.Mesh(this.geometry, this.material);
      });
    }
    draw(waterTexture, causticsTexture) {
      const u = this.material.uniforms;
      u.water.value = waterTexture;
      u.causticTex.value = causticsTexture;
      u.hasBot.value = botModel ? 1 : 0;
      this.material.side = THREE.FrontSide;
      u.underwater.value = true;
      renderer.render(this.mesh, camera);
      this.material.side = THREE.BackSide;
      u.underwater.value = false;
      renderer.render(this.mesh, camera);
    }
  }

  class Pool {
    constructor() {
      this._geometry = new THREE.BufferGeometry();
      const vertices = new Float32Array([
        -1, -1, -1, -1, -1, 1, -1, 1, -1, -1, 1, 1,
        1, -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1,
        -1, -1, -1, 1, -1, -1, -1, -1, 1, 1, -1, 1,
        -1, 1, -1, -1, 1, 1, 1, 1, -1, 1, 1, 1,
        -1, -1, -1, -1, 1, -1, 1, -1, -1, 1, 1, -1,
        -1, -1, 1, 1, -1, 1, -1, 1, 1, 1, 1, 1,
      ]);
      const indices = new Uint32Array([
        0, 1, 2, 2, 1, 3, 4, 5, 6, 6, 5, 7, 12, 13, 14, 14, 13, 15,
        16, 17, 18, 18, 17, 19, 20, 21, 22, 22, 21, 23,
      ]);
      this._geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
      this._geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      this.loaded = Promise.all([
        loadFile('shaders/pool/vertex.glsl'),
        loadFile('shaders/pool/fragment.glsl'),
      ]).then(([vertexShader, fragmentShader]) => {
        this._material = new THREE.RawShaderMaterial({
          uniforms: Object.assign({
            light: { value: LIGHT },
            tiles: { value: tiles },
            water: { value: null },
            causticTex: { value: null },
          }, botUniforms),
          vertexShader, fragmentShader,
        });
        this._mesh = new THREE.Mesh(this._geometry, this._material);
      });
    }
    draw(waterTexture, causticsTexture) {
      this._material.uniforms.water.value = waterTexture;
      this._material.uniforms.causticTex.value = causticsTexture;
      renderer.render(this._mesh, camera);
    }
  }

  const waterSimulation = new WaterSimulation();
  const water = new Water();
  const caustics = new Caustics(water.geometry);
  const pool = new Pool();

  // ---------------------------------------------------------------------------
  // Surroundings: sky dome and a tiled pool deck the pool is sunk into
  // ---------------------------------------------------------------------------
  const HORIZON = new THREE.Color(0.78, 0.86, 0.93);
  const world = new THREE.Scene();
  world.fog = new THREE.Fog(HORIZON, 9, 40);
  {
    const sky = new THREE.Mesh(
      new THREE.SphereBufferGeometry(60, 32, 16),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        uniforms: {
          zenith: { value: new THREE.Color(0.16, 0.38, 0.72) },
          horizon: { value: HORIZON },
          sunDir: { value: lightVec },
        },
        vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: `
          uniform vec3 zenith; uniform vec3 horizon; uniform vec3 sunDir; varying vec3 vDir;
          void main() {
            float h = clamp(vDir.y, 0.0, 1.0);
            vec3 c = mix(horizon, zenith, pow(h, 0.55));
            float s = max(dot(normalize(vDir), sunDir), 0.0);
            c += vec3(1.0, 0.92, 0.8) * (pow(s, 600.0) * 4.0 + pow(s, 12.0) * 0.18);
            gl_FragColor = vec4(c, 1.0);
          }`,
      }),
    );
    world.add(sky);

    // deck: four slabs around the 2 x 2 opening, at rim height
    const tl = new THREE.TextureLoader();
    const deckMap = tl.load('env/tiles_diff.webp');
    deckMap.encoding = THREE.sRGBEncoding;
    const deckNor = tl.load('env/tiles_nor.webp');
    [deckMap, deckNor].forEach((t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = renderer.capabilities.getMaxAnisotropy(); });
    const deckMat = new THREE.MeshStandardMaterial({ map: deckMap, normalMap: deckNor, roughness: 0.75, metalness: 0, color: new THREE.Color(0.9, 0.9, 0.9) });
    const S = 40, MX = POOL.hx, MZ = POOL.hz;
    const slab = (x0, z0, x1, z1) => {
      const w = x1 - x0, d = z1 - z0;
      const g = new THREE.PlaneBufferGeometry(w, d);
      const uv = g.attributes.uv;
      for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * w * 0.9, uv.getY(i) * d * 0.9);   // paving tiles, ~2 per metre
      const m = new THREE.Mesh(g, deckMat);
      m.rotation.x = -Math.PI / 2;
      m.position.set((x0 + x1) / 2, RIM_Y, (z0 + z1) / 2);
      world.add(m);
    };
    slab(-S, -S, S, -MZ);
    slab(-S, MZ, S, S);
    slab(-S, -MZ, -MX, MZ);
    slab(MX, -MZ, S, MZ);
    // coping: a slightly raised stone edge around the pool
    const copeMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.86, 0.86, 0.84), roughness: 0.6 });
    const cw = 0.08, ch = 0.012;
    [[0, -MZ - cw / 2, 2 * MX + 2 * cw, cw], [0, MZ + cw / 2, 2 * MX + 2 * cw, cw], [-MX - cw / 2, 0, cw, 2 * MZ], [MX + cw / 2, 0, cw, 2 * MZ]].forEach(([x, z, w, d]) => {
      const b = new THREE.Mesh(new THREE.BoxBufferGeometry(w, ch, d), copeMat);
      b.position.set(x, RIM_Y + ch / 2, z);
      world.add(b);
    });
    world.add(new THREE.HemisphereLight(0xdfeeff, 0x8a8f80, 0.75));
    const sun = new THREE.DirectionalLight(0xfff4e0, 0.9);
    sun.position.copy(lightVec).multiplyScalar(10);
    world.add(sun);
  }

  // ---------------------------------------------------------------------------
  // Vehicle scene and material (keeps the model's own PBR materials)
  // ---------------------------------------------------------------------------
  const botScene = new THREE.Scene();
  botScene.add(new THREE.HemisphereLight(0xdff4ff, 0x335566, 0.7));
  const botSun = new THREE.DirectionalLight(0xffffff, 0.9);
  botSun.position.copy(lightVec).multiplyScalar(5);
  botScene.add(botSun);

  const botShared = {
    causticTex: { value: null },
    uLight: { value: lightVec },
    uPass: { value: 0 },        // 0 = drawn directly, 1 = off-screen for refraction
  };
  function underwaterize(material) {
    material.envMap = textureCube;
    material.envMapIntensity = 0.5;
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, botShared);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vUwPos;\nvarying vec3 vUwNormal;')
        .replace('#include <project_vertex>', `#include <project_vertex>
          vUwPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
          vUwNormal = normalize(mat3(modelMatrix) * objectNormal);`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vUwPos;
          varying vec3 vUwNormal;
          uniform sampler2D causticTex;
          uniform vec3 uLight;
          uniform float uPass;`)
        .replace('#include <tonemapping_fragment>', `
          if (vUwPos.y < 0.0) {
            // sunlight refracted at the surface, focused into caustics
            vec3 refr = -refract(-uLight, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
            vec2 cuv = 0.75 * ((vUwPos.xz - vUwPos.y * refr.xz / refr.y) / vec2(${POOL.hx.toFixed(4)}, ${POOL.hz.toFixed(4)})) * 0.5 + 0.5;
            vec4 cau = texture2D(causticTex, cuv);
            float up = max(0.0, dot(normalize(vUwNormal), refr));
            gl_FragColor.rgb += diffuseColor.rgb * up * cau.r * cau.g * 1.4;
            // seen through a pool wall (cut-away), tint like the pool's own walls;
            // seen through the surface, the water shader applies the tint
            if (uPass < 0.5) gl_FragColor.rgb *= vec3(0.4, 0.9, 1.0) * 1.2;
          } else if (uPass > 0.5) {
            discard;   // above-water parts are drawn directly, not refracted
          }
          #include <tonemapping_fragment>`);
    };
    material.needsUpdate = true;
  }

  // ---------------------------------------------------------------------------
  // Model
  // ---------------------------------------------------------------------------
  const urlParams = new URLSearchParams(window.location.search);
  const requested = (urlParams.get('model') || 'nebula').toLowerCase();
  const MODELS = {
    nebula: { file: 'models/nebula.glb', name: 'AUV Nebula' },
    moses: { file: 'models/moses.glb', name: 'AUV Moses', flipX: true, sway: true },   // has lateral thrusters
    marco: { file: 'models/marco.glb', name: 'AUV Marco' },
  };
  const MODEL = MODELS[requested] || MODELS.nebula;
  document.body.dataset.sway = MODEL.sway ? 'yes' : 'no';
  document.title = MODEL.name + ' · Outside view · AUV IIITDM';
  const badge = document.getElementById('modelBadge');
  if (badge) badge.textContent = MODEL.name;

  let botModel = null;
  const bot = {
    root: new THREE.Group(),
    pos: new THREE.Vector3(0, -0.3, 0.6),
    vel: new THREE.Vector3(),
    yaw: 0,
    yawRate: 0,
    half: new THREE.Vector3(0.35, 0.2, 0.35),
    tiltX: 0, tiltZ: 0,
    drag: null,                  // target point while being dragged
    wasBreaching: false,
  };
  botScene.add(bot.root);

  const gltfLoader = new THREE.GLTFLoader();
  const dracoLoader = new THREE.DRACOLoader();
  dracoLoader.setDecoderPath('https://cdn.jsdelivr.net/npm/three@v0.113.0/examples/js/libs/draco/gltf/');
  gltfLoader.setDRACOLoader(dracoLoader);

  gltfLoader.load(MODEL.file, (gltf) => {
    const model = gltf.scene;
    const junk = [];
    model.traverse((o) => { if (o.isCamera || o.isLight) junk.push(o); });
    junk.forEach((o) => o.parent && o.parent.remove(o));
    model.traverse((o) => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach((m) => { if (m && m.isMeshStandardMaterial) underwaterize(m); });
    });
    if (MODEL.flipX) model.rotation.x = Math.PI;

    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    model.scale.setScalar(VEHICLE_LEN / Math.max(size.x, size.y, size.z, 1e-3));
    box.setFromObject(model);
    model.position.sub(box.getCenter(new THREE.Vector3()));
    box.getSize(size);
    bot.half.copy(size).multiplyScalar(0.5);
    botUniforms.botRadius.value = (bot.half.x + bot.half.z) * 0.5 * 0.9;
    bot.root.add(model);
    botModel = model;
    dracoLoader.dispose();
    loadUI.done();
  }, (p) => loadUI.progress(p.loaded, p.total), (err) => {
    console.error('Error loading ' + MODEL.file, err);
    loadUI.fail();
  });

  // ---------------------------------------------------------------------------
  // Input: keyboard, on-screen keys, touch joysticks
  //   W/S or up/down: forward/back · A/D: sideways · Q/E or left/right: turn
  //   Space/Shift: up/down · drag the vehicle to move it · drag elsewhere: orbit
  // ---------------------------------------------------------------------------
  const keys = {};
  const joy = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
  const keyButtons = {};
  const showKey = (k, on) => (keyButtons[k] || []).forEach((b) => b.classList.toggle('is-down', on));

  window.addEventListener('keydown', (e) => {
    if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
    const k = e.key.toLowerCase();
    keys[k] = true;
    showKey(k, true);
    if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
  });
  window.addEventListener('keyup', (e) => { const k = e.key.toLowerCase(); keys[k] = false; showKey(k, false); });
  window.addEventListener('blur', () => { for (const k in keys) { keys[k] = false; showKey(k, false); } });

  document.querySelectorAll('.controls [data-key]').forEach((b) => {
    const k = b.dataset.key;
    (keyButtons[k] = keyButtons[k] || []).push(b);
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { b.setPointerCapture(e.pointerId); } catch (_) { /* pointer gone */ }
      keys[k] = true;
      b.classList.add('is-down');
    });
    const up = () => { keys[k] = false; b.classList.remove('is-down'); };
    b.addEventListener('pointerup', up);
    b.addEventListener('pointercancel', up);
    b.addEventListener('lostpointercapture', up);
    b.addEventListener('contextmenu', (e) => e.preventDefault());
  });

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
      const curve = (v) => { const a = Math.max(0, Math.abs(v) - 0.12) / 0.88; return Math.sign(v) * (a * a * 0.4 + a * 0.6); };
      joy[side].x = curve(dx / R);
      joy[side].y = curve(-dy / R);
    };
    base.addEventListener('pointerdown', (e) => { e.preventDefault(); id = e.pointerId; base.setPointerCapture(id); base.classList.add('is-active'); set(e); });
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

  const clamp1 = (x) => Math.max(-1, Math.min(1, x));
  function readInput() {
    return {
      f: clamp1(((keys.w || keys.arrowup) ? 1 : 0) - ((keys.s || keys.arrowdown) ? 1 : 0) + joy.left.y),
      r: clamp1((keys.d ? 1 : 0) - (keys.a ? 1 : 0) + joy.left.x),
      u: clamp1(((keys[' '] || keys.r) ? 1 : 0) - ((keys.shift || keys.f) ? 1 : 0) + joy.right.y),
      turn: clamp1(((keys.e || keys.arrowright) ? 1 : 0) - ((keys.q || keys.arrowleft) ? 1 : 0) + joy.right.x),
    };
  }

  // Pointer: drag the vehicle across the pool, otherwise orbit; hovering stirs the water
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  const setRay = (e) => {
    const r = canvas.getBoundingClientRect();
    ndc.set((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
  };
  let dragId = null;
  // capture phase: decide before OrbitControls sees the press
  canvas.addEventListener('pointerdown', (e) => {
    if (!botModel) return;
    setRay(e);
    if (raycaster.intersectObject(bot.root, true).length) {
      dragId = e.pointerId;
      controls.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      canvas.classList.add('is-looking');
      plane.constant = -bot.pos.y;
    }
  }, true);
  canvas.addEventListener('pointermove', (e) => {
    setRay(e);
    if (dragId === e.pointerId) {
      if (raycaster.ray.intersectPlane(plane, hit)) bot.drag = hit.clone();
      return;
    }
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      plane.constant = 0;
      if (raycaster.ray.intersectPlane(plane, hit) && Math.abs(hit.x) < POOL.hx && Math.abs(hit.z) < POOL.hz) {
        waterSimulation.addDrop(hit.x, hit.z, 0.05, 0.008);
      }
    }
  });
  const endDrag = (e) => {
    if (dragId !== e.pointerId) return;
    dragId = null;
    bot.drag = null;
    controls.enabled = true;
    canvas.classList.remove('is-looking');
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  // ---------------------------------------------------------------------------
  // Vehicle motion: thrust with inertia and water drag, frame-rate independent
  // ---------------------------------------------------------------------------
  const MAX_SPEED = 0.3, MAX_VERT = 0.14, MAX_YAW = 1.0;   // pool units/s, rad/s
  const _fwd = new THREE.Vector3(), _right = new THREE.Vector3(), _want = new THREE.Vector3();

  function stepBot(dt, t) {
    if (!botModel) return;
    const inp = readInput();
    const c = Math.cos(bot.yaw), s = Math.sin(bot.yaw);
    _fwd.set(-s, 0, -c);
    _right.set(c, 0, -s);

    if (bot.drag) {
      // follow the pointer like a hand on a tether
      _want.set(bot.drag.x - bot.pos.x, 0, bot.drag.z - bot.pos.z).multiplyScalar(4);
      if (_want.length() > MAX_SPEED * 1.6) _want.setLength(MAX_SPEED * 1.6);
      _want.y = 0;
    } else {
      _want.set(0, 0, 0).addScaledVector(_fwd, inp.f * MAX_SPEED).addScaledVector(_right, (MODEL.sway ? inp.r : 0) * MAX_SPEED * 0.75);
      _want.y = inp.u * MAX_VERT;
    }
    // thrusters spin up, water drag slows it down
    const k = 1 - Math.exp(-dt * (_want.lengthSq() > 1e-6 ? 2.2 : 1.4));
    bot.vel.lerp(_want, k);
    bot.yawRate += (-inp.turn * MAX_YAW - bot.yawRate) * (1 - Math.exp(-dt * 3));
    bot.yaw += bot.yawRate * dt;
    bot.pos.addScaledVector(bot.vel, dt);

    // stay inside the pool (footprint turns with the vehicle)
    const ac = Math.abs(Math.cos(bot.yaw)), as = Math.abs(Math.sin(bot.yaw));
    const hx = ac * bot.half.x + as * bot.half.z, hz = as * bot.half.x + ac * bot.half.z;
    const lim = (axis, lo, hi) => {
      if (bot.pos[axis] < lo) { bot.pos[axis] = lo; bot.vel[axis] = Math.abs(bot.vel[axis]) * 0.2; }
      if (bot.pos[axis] > hi) { bot.pos[axis] = hi; bot.vel[axis] = -Math.abs(bot.vel[axis]) * 0.2; }
    };
    lim('x', -POOL.hx + hx, POOL.hx - hx);
    lim('z', -POOL.hz + hz, POOL.hz - hz);
    lim('y', -POOL.depth + bot.half.y, bot.half.y * 0.45);           // can surface, half out of the water

    // attitude: leans into acceleration, slight bob from slow pool currents
    const vf = bot.vel.dot(_fwd), vr = bot.vel.dot(_right);
    bot.tiltX += (-vf * 0.35 - bot.tiltX) * (1 - Math.exp(-dt * 3));
    bot.tiltZ += (vr * 0.35 + bot.yawRate * vf * 0.25 - bot.tiltZ) * (1 - Math.exp(-dt * 3));
    bot.root.position.set(bot.pos.x, bot.pos.y + Math.sin(t * 0.9) * 0.003, bot.pos.z);
    bot.root.rotation.set(bot.tiltX + Math.sin(t * 0.7) * 0.01, bot.yaw, bot.tiltZ, 'YXZ');
    botUniforms.botPos.value.copy(bot.root.position);

    // the water reacts: wake near the surface, a splash when breaking through it
    const top = bot.pos.y + bot.half.y;
    const speed = Math.hypot(bot.vel.x, bot.vel.z) + Math.abs(bot.vel.y);
    const breaching = top > -0.01;
    if (breaching !== bot.wasBreaching && Math.abs(bot.vel.y) > 0.04) {
      const strength = Math.min(0.03, Math.abs(bot.vel.y) * 0.15);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        waterSimulation.addDrop(bot.pos.x + Math.cos(a) * hx, bot.pos.z + Math.sin(a) * hz, 0.05, breaching ? strength : -strength);
      }
    }
    bot.wasBreaching = breaching;
    if (top > -0.06 && speed > 0.02) {
      const depthFactor = 1 - Math.min(1, Math.max(0, -top / 0.06));
      waterSimulation.addDrop(bot.pos.x - _fwd.x * hz * Math.sign(vf || 1), bot.pos.z - _fwd.z * hz * Math.sign(vf || 1), 0.045, 0.008 * depthFactor * Math.min(1, speed / MAX_SPEED));
    }
  }

  // ---------------------------------------------------------------------------
  // Resize and loop
  // ---------------------------------------------------------------------------
  window.addEventListener('resize', () => {
    width = window.innerWidth;
    height = window.innerHeight;
    renderer.setSize(width, height);
    botRT.setSize(Math.floor(width * PR), Math.floor(height * PR));
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  });

  let lastTime = performance.now();
  let rippleClock = 0;
  const _follow = new THREE.Vector3();
  const transparent = new THREE.Color(0, 0, 0);

  function animate() {
    const now = performance.now();
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;
    const t = now / 1000;

    stepBot(dt, t);
    if (botModel && dragId === null) {
      // the view's focus glides after the vehicle, camera keeps its offset
      const k = 1 - Math.exp(-dt * 1.5);
      _follow.set(bot.pos.x, Math.max(bot.pos.y, -POOL.depth * 0.6), bot.pos.z).sub(controls.target).multiplyScalar(k);
      controls.target.add(_follow);
      camera.position.add(_follow);
    }
    controls.update();

    rippleClock += dt;
    if (rippleClock > 0.12) {
      rippleClock = 0;
      waterSimulation.addDrop((Math.random() * 2 - 1) * POOL.hx, (Math.random() * 2 - 1) * POOL.hz, 0.04, (Math.random() < 0.5 ? 1 : -1) * 0.004);
    }
    waterSimulation.stepSimulation();
    waterSimulation.updateNormals();
    const waterTexture = waterSimulation.texture.texture;
    caustics.update(waterTexture);
    const causticsTexture = caustics.texture.texture;
    botShared.causticTex.value = causticsTexture;

    // 1. the vehicle alone, for the water's refraction
    if (botModel) {
      botShared.uPass.value = 1;
      renderer.setRenderTarget(botRT);
      renderer.setClearColor(transparent, 0);
      renderer.clear();
      renderer.render(botScene, camera);
    }

    // 2. the frame: sky and deck, pool, vehicle (for parts above water or seen
    //    through a wall), then the water surface on top with depth testing
    renderer.setRenderTarget(null);
    renderer.setClearColor(HORIZON, 1);
    renderer.clear();
    renderer.render(world, camera);
    pool.draw(waterTexture, causticsTexture);
    if (botModel) {
      botShared.uPass.value = 0;
      renderer.render(botScene, camera);
    }
    water.draw(waterTexture, causticsTexture);

    window.requestAnimationFrame(animate);
  }

  Promise.all([waterSimulation.loaded, caustics.loaded, water.loaded, pool.loaded]).then(() => {
    for (let i = 0; i < 20; i++) {
      waterSimulation.addDrop((Math.random() * 2 - 1) * POOL.hx, (Math.random() * 2 - 1) * POOL.hz, 0.06, (i & 1) ? 0.015 : -0.015);
    }
    animate();
  });

  // "Dive in" opens the realistic dive viewer for the same vehicle
  const modeBtn = document.getElementById('modeToggle');
  if (modeBtn) {
    modeBtn.textContent = 'Dive in';
    modeBtn.addEventListener('click', () => {
      const q = new URLSearchParams(window.location.search);
      q.delete('view');
      window.location.search = q.toString();
    });
  }
});
