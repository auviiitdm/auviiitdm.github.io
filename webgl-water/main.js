
const canvas = document.getElementById('canvas');

// Canvas fills the window; kept in sync on resize below
let width = window.innerWidth;
let height = window.innerHeight;

// Colors
const black = new THREE.Color('black');
const white = new THREE.Color('white');
const bgcolor = new THREE.Color(0x1a1a2e);  // Dark blue instead of black

function loadFile(filename) {
  return new Promise((resolve, reject) => {
    const loader = new THREE.FileLoader();

    // version tag so updated shaders are not served from an old cache
    const url = filename.endsWith('.glsl') ? filename + '?v=40' : filename;
    loader.load(url, (data) => {
      resolve(data);
    }, undefined, reject);
  });
}

// Loading overlay (the models are large, so show real progress)
const loadUI = (() => {
  const box = document.getElementById('loader');
  const bar = document.getElementById('loaderBar');
  const text = document.getElementById('loaderText');
  const mb = (b) => (b / 1048576).toFixed(0);
  return {
    progress(loaded, total) {
      if (!box) return;
      if (total > 0) {
        const p = Math.min(100, loaded / total * 100);
        bar.style.width = p.toFixed(1) + '%';
        text.textContent = 'Loading 3D model… ' + p.toFixed(0) + '% (' + mb(loaded) + ' / ' + mb(total) + ' MB)';
      } else {
        text.textContent = 'Loading 3D model… ' + mb(loaded) + ' MB';
      }
    },
    done() { if (box) box.classList.add('is-done'); },
    fail() { if (text) text.textContent = 'Could not load the 3D model. Check your connection and reload.'; },
  };
})();

// Shader chunks
loadFile('shaders/utils.glsl').then((utils) => {
  THREE.ShaderChunk['utils'] = utils;

  // Create Renderer
  const camera = new THREE.PerspectiveCamera(70, width / height, 0.005, 100);

  const renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(width, height);
  renderer.autoClear = false;

  // Underwater haze
  const fogColor = new THREE.Color(0.04, 0.26, 0.36);
  const FOG_DENSITY = 0.85;

  // Light direction
  const light = [0.7559289460184544, 0.7559289460184544, -0.3779644730092272];

  // Create mouse Controls
  const controls = new THREE.TrackballControls(
    camera,
    canvas
  );

  controls.handleResize();

  controls.rotateSpeed = 2.5;  // Camera rotation enabled
  controls.zoomSpeed = 5.0;  // Zoom enabled
  controls.panSpeed = 0.9;  // Camera panning enabled
  controls.dynamicDampingFactor = 0.9;

  // Ray caster
  const raycaster = new THREE.Raycaster();
  const mouse = new THREE.Vector2();
  const targetgeometry = new THREE.PlaneGeometry(2, 2);
  for (let vertex of targetgeometry.vertices) {
    vertex.z = - vertex.y;
    vertex.y = 0.;
  }
  const targetmesh = new THREE.Mesh(targetgeometry);

  // Textures
  const cubetextureloader = new THREE.CubeTextureLoader();

  const textureCube = cubetextureloader.load([
    'xpos.jpg', 'xneg.jpg',
    'ypos.jpg', 'ypos.jpg',
    'zpos.jpg', 'zneg.jpg',
  ]);

  const textureloader = new THREE.TextureLoader();

  const tiles = textureloader.load('tiles.jpg');

  class WaterSimulation {

    constructor() {
      this._camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0, 2000);

      this._geometry = new THREE.PlaneBufferGeometry(2, 2);

      this._textureA = new THREE.WebGLRenderTarget(128, 128, { type: THREE.FloatType });
      this._textureB = new THREE.WebGLRenderTarget(128, 128, { type: THREE.FloatType });
      this.texture = this._textureA;

      const shadersPromises = [
        loadFile('shaders/simulation/vertex.glsl'),
        loadFile('shaders/simulation/drop_fragment.glsl'),
        loadFile('shaders/simulation/normal_fragment.glsl'),
        loadFile('shaders/simulation/update_fragment.glsl'),
      ];

      this.loaded = Promise.all(shadersPromises)
        .then(([vertexShader, dropFragmentShader, normalFragmentShader, updateFragmentShader]) => {
          const dropMaterial = new THREE.RawShaderMaterial({
            uniforms: {
              center: { value: [0, 0] },
              radius: { value: 0 },
              strength: { value: 0 },
              texture: { value: null },
            },
            vertexShader: vertexShader,
            fragmentShader: dropFragmentShader,
          });

          const normalMaterial = new THREE.RawShaderMaterial({
            uniforms: {
              delta: { value: [1 / 128, 1 / 128] },  // TODO: Remove this useless uniform and hardcode it in shaders?
              texture: { value: null },
            },
            vertexShader: vertexShader,
            fragmentShader: normalFragmentShader,
          });

          const updateMaterial = new THREE.RawShaderMaterial({
            uniforms: {
              delta: { value: [1 / 128, 1 / 128] },  // TODO: Remove this useless uniform and hardcode it in shaders?
              texture: { value: null },
            },
            vertexShader: vertexShader,
            fragmentShader: updateFragmentShader,
          });

          this._dropMesh = new THREE.Mesh(this._geometry, dropMaterial);
          this._normalMesh = new THREE.Mesh(this._geometry, normalMaterial);
          this._updateMesh = new THREE.Mesh(this._geometry, updateMaterial);
        });
    }

    // Add a drop of water at the (x, y) coordinate (in the range [-1, 1])
    addDrop(renderer, x, y, radius, strength) {
      this._dropMesh.material.uniforms['center'].value = [x, y];
      this._dropMesh.material.uniforms['radius'].value = radius;
      this._dropMesh.material.uniforms['strength'].value = strength;

      this._render(renderer, this._dropMesh);
    }

    stepSimulation(renderer) {
      this._render(renderer, this._updateMesh);
    }

    updateNormals(renderer) {
      this._render(renderer, this._normalMesh);
    }

    _render(renderer, mesh) {
      // Swap textures
      const oldTexture = this.texture;
      const newTexture = this.texture === this._textureA ? this._textureB : this._textureA;

      mesh.material.uniforms['texture'].value = oldTexture.texture;

      renderer.setRenderTarget(newTexture);

      // TODO Camera is useless here, what should be done?
      renderer.render(mesh, this._camera);

      this.texture = newTexture;
    }

  }


  class Caustics {

    constructor(lightFrontGeometry) {
      this._camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0, 2000);

      this._geometry = lightFrontGeometry;

      this.texture = new THREE.WebGLRenderTarget(512, 512, { type: THREE.UNSIGNED_BYTE });

      const shadersPromises = [
        loadFile('shaders/caustics/vertex.glsl'),
        loadFile('shaders/caustics/fragment.glsl')
      ];

      this.loaded = Promise.all(shadersPromises)
        .then(([vertexShader, fragmentShader]) => {
          const material = new THREE.RawShaderMaterial({
            uniforms: {
              light: { value: light },
              water: { value: null },
            },
            vertexShader: vertexShader,
            fragmentShader: fragmentShader,
          });

          this._causticMesh = new THREE.Mesh(this._geometry, material);
        });
    }

    update(renderer, waterTexture) {
      this._causticMesh.material.uniforms['water'].value = waterTexture;

      renderer.setRenderTarget(this.texture);
      renderer.setClearColor(black, 0);
      renderer.clear();

      // TODO Camera is useless here, what should be done?
      renderer.render(this._causticMesh, this._camera);
    }

  }


  class Water {

    constructor() {
      this.geometry = new THREE.PlaneBufferGeometry(2, 2, 100, 100);  // Reduced from 200x200

      const shadersPromises = [
        loadFile('shaders/water/vertex.glsl'),
        loadFile('shaders/water/fragment.glsl')
      ];

      this.loaded = Promise.all(shadersPromises)
        .then(([vertexShader, fragmentShader]) => {
          this.material = new THREE.RawShaderMaterial({
            uniforms: {
              light: { value: light },
              tiles: { value: tiles },
              sky: { value: textureCube },
              water: { value: null },
              causticTex: { value: null },
              underwater: { value: false },
              fogDensity: { value: 0 },
              fogColor: { value: fogColor },
            },
            vertexShader: vertexShader,
            fragmentShader: fragmentShader,
          });

          this.mesh = new THREE.Mesh(this.geometry, this.material);
        });
    }

    draw(renderer, waterTexture, causticsTexture, fog) {
      this.material.uniforms['water'].value = waterTexture;
      this.material.uniforms['causticTex'].value = causticsTexture;
      this.material.uniforms['fogDensity'].value = fog;

      this.material.side = THREE.FrontSide;
      this.material.uniforms['underwater'].value = true;
      renderer.render(this.mesh, camera);

      this.material.side = THREE.BackSide;
      this.material.uniforms['underwater'].value = false;
      renderer.render(this.mesh, camera);
    }

  }


  class Pool {

    constructor() {
      this._geometry = new THREE.BufferGeometry();
      const vertices = new Float32Array([
        -1, -1, -1,
        -1, -1, 1,
        -1, 1, -1,
        -1, 1, 1,
        1, -1, -1,
        1, 1, -1,
        1, -1, 1,
        1, 1, 1,
        -1, -1, -1,
        1, -1, -1,
        -1, -1, 1,
        1, -1, 1,
        -1, 1, -1,
        -1, 1, 1,
        1, 1, -1,
        1, 1, 1,
        -1, -1, -1,
        -1, 1, -1,
        1, -1, -1,
        1, 1, -1,
        -1, -1, 1,
        1, -1, 1,
        -1, 1, 1,
        1, 1, 1
      ]);
      const indices = new Uint32Array([
        0, 1, 2,
        2, 1, 3,
        4, 5, 6,
        6, 5, 7,
        12, 13, 14,
        14, 13, 15,
        16, 17, 18,
        18, 17, 19,
        20, 21, 22,
        22, 21, 23
      ]);

      this._geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
      this._geometry.setIndex(new THREE.BufferAttribute(indices, 1));

      const shadersPromises = [
        loadFile('shaders/pool/vertex.glsl'),
        loadFile('shaders/pool/fragment.glsl')
      ];

      this.loaded = Promise.all(shadersPromises)
        .then(([vertexShader, fragmentShader]) => {
          this._material = new THREE.RawShaderMaterial({
            uniforms: {
              light: { value: light },
              tiles: { value: tiles },
              water: { value: null },
              causticTex: { value: null },
              camPos: { value: new THREE.Vector3() },
              fogDensity: { value: 0 },
              fogColor: { value: fogColor },
            },
            vertexShader: vertexShader,
            fragmentShader: fragmentShader,
          });
          this._material.side = THREE.FrontSide;

          this._mesh = new THREE.Mesh(this._geometry, this._material);
        });
    }

    draw(renderer, waterTexture, causticsTexture, fog) {
      this._material.uniforms['water'].value = waterTexture;
      this._material.uniforms['causticTex'].value = causticsTexture;
      this._material.uniforms['camPos'].value.copy(camera.position);
      this._material.uniforms['fogDensity'].value = fog;

      renderer.render(this._mesh, camera);
    }

  }


  class Debug {

    constructor() {
      this._camera = new THREE.OrthographicCamera(0, 1, 1, 0, 0, 1);
      this._geometry = new THREE.PlaneBufferGeometry();

      const shadersPromises = [
        loadFile('shaders/debug/vertex.glsl'),
        loadFile('shaders/debug/fragment.glsl')
      ];

      this.loaded = Promise.all(shadersPromises)
        .then(([vertexShader, fragmentShader]) => {
          this._material = new THREE.RawShaderMaterial({
            uniforms: {
              texture: { value: null },
            },
            vertexShader: vertexShader,
            fragmentShader: fragmentShader,
          });

          this._mesh = new THREE.Mesh(this._geometry, this._material);
        });
    }

    draw(renderer, texture) {
      this._material.uniforms['texture'].value = texture;

      renderer.setRenderTarget(null);
      renderer.render(this._mesh, this._camera);
    }

  }

  const waterSimulation = new WaterSimulation();
  const water = new Water();
  const caustics = new Caustics(water.geometry);
  const pool = new Pool();

  const debug = new Debug();

  // Keyboard controls for bot movement
  const keys = {};
  const moveSpeed = 0.02;

  // Determine which model to load from URL param
  const urlParams = new URLSearchParams(window.location.search);
  const requestedModel = (urlParams.get('model') || 'nebula').toLowerCase();
  let modelName = 'nebula';
  // optimised (Draco-compressed) models: 2-4 MB instead of 77-98 MB
  let modelFile = 'models/nebula.glb';

  if (requestedModel === 'moses') {
    modelName = 'moses';
    modelFile = 'models/moses.glb';
  } else if (requestedModel === 'marco') {
    modelName = 'marco';
    modelFile = 'models/marco.glb';
  }

  document.title = (modelName === 'marco' ? 'AUV Marco' : modelName.charAt(0).toUpperCase() + modelName.slice(1)) + ' - AUV 3D Viewer';
  const badge = document.getElementById('modelBadge');
  if (badge) {
    badge.textContent = (modelName === 'marco' ? 'AUV Marco' : (modelName === 'moses' ? 'AUV Moses' : 'AUV Nebula')) + ' (3D)';
  }

  let botCenter = new THREE.Vector3(0, -0.5, 0);

  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    keys[k] = true;
    if (mode === 'dive' && [' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) e.preventDefault();
  });

  window.addEventListener('keyup', (e) => {
    keys[e.key.toLowerCase()] = false;
  });
  window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; });

  function updateBotMovement() {
    if (!botModel || mode !== 'orbit') return;

    let moved = false;
    const botRadius = 0.35;

    if (keys['arrowup'] || keys['w']) {
      botCenter.z -= moveSpeed;
      moved = true;
    }
    if (keys['arrowdown'] || keys['s']) {
      botCenter.z += moveSpeed;
      moved = true;
    }
    if (keys['q']) {
      botCenter.y += moveSpeed;
      moved = true;
    }
    if (keys['e']) {
      botCenter.y -= moveSpeed;
      moved = true;
    }

    botCenter.x = Math.max(-1.0 + botRadius, Math.min(1.0 - botRadius, botCenter.x));
    botCenter.z = Math.max(-1.0 + botRadius, Math.min(1.0 - botRadius, botCenter.z));
    botCenter.y = Math.max(-1.0 + botRadius, Math.min(0.5 - botRadius, botCenter.y));

    if (moved) {
      botModel.position.copy(botCenter);

      const waterSurfaceY = 0;
      const prevY = botModel.position.y - (keys['q'] ? moveSpeed : 0) + (keys['e'] ? moveSpeed : 0);
      const isBreachingSurface = (prevY < waterSurfaceY && botCenter.y >= waterSurfaceY) ||
        (prevY > waterSurfaceY && botCenter.y <= waterSurfaceY);

      if (isBreachingSurface) {
        for (let i = 0; i < 8; i++) {
          const angle = (i / 8) * Math.PI * 2;
          const splashDist = 0.2;
          const splashX = botCenter.x + Math.cos(angle) * splashDist;
          const splashZ = botCenter.z + Math.sin(angle) * splashDist;
          waterSimulation.addDrop(renderer, splashX, splashZ, 0.05, 0.08);
        }
      } else if (Math.abs(botCenter.y - waterSurfaceY) < 0.1) {
        waterSimulation.addDrop(renderer, botCenter.x, botCenter.z, 0.03, 0.03);
      } else {
        waterSimulation.addDrop(renderer, botCenter.x, botCenter.z, 0.02, 0.01);
      }
    }
  }


  // =========================================================================
  // DIVE MODE: first-person swimming inside the pool
  // Pool interior: x,z in [-1, 1], floor at y = -1, water surface at y = 0
  // =========================================================================
  let mode = 'dive';
  const dive = {
    pos: new THREE.Vector3(0, -0.42, 0.86),
    vel: new THREE.Vector3(),
    yaw: 0,
    pitch: -0.08,
    wheel: 0,
    touch: { f: 0, u: 0 },
  };
  const DIVE_SPEED = 0.5;          // pool units per second
  const BOUNDS = 0.93;             // stay off the walls
  const FLOOR = -0.93, CEILING = -0.05;  // stay underwater
  let botAvoidRadius = 0.42;
  const botBase = new THREE.Vector3(0, -0.5, 0);

  function applyDiveCamera() {
    camera.up.set(0, 1, 0);
    camera.position.copy(dive.pos);
    camera.rotation.order = 'YXZ';
    camera.rotation.set(dive.pitch, dive.yaw, 0);
  }

  // Look around: drag with mouse or one finger
  let lookPointer = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (mode !== 'dive') return;
    lookPointer = { id: e.pointerId, x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('is-looking');
  });
  canvas.addEventListener('pointermove', (e) => {
    if (mode !== 'dive' || !lookPointer || e.pointerId !== lookPointer.id) return;
    const k = e.pointerType === 'touch' ? 0.006 : 0.0035;
    dive.yaw -= (e.clientX - lookPointer.x) * k;
    dive.pitch -= (e.clientY - lookPointer.y) * k;
    dive.pitch = Math.max(-1.35, Math.min(1.35, dive.pitch));
    lookPointer.x = e.clientX;
    lookPointer.y = e.clientY;
  });
  const endLook = (e) => {
    if (lookPointer && e.pointerId === lookPointer.id) {
      lookPointer = null;
      canvas.classList.remove('is-looking');
    }
  };
  canvas.addEventListener('pointerup', endLook);
  canvas.addEventListener('pointercancel', endLook);

  // Scroll wheel swims forward / back
  canvas.addEventListener('wheel', (e) => {
    if (mode !== 'dive') return;
    e.preventDefault();
    dive.wheel = Math.max(-2.5, Math.min(2.5, dive.wheel - e.deltaY * 0.004));
  }, { passive: false });

  // On-screen buttons (phones / tablets): hold to swim
  document.querySelectorAll('[data-swim]').forEach((btn) => {
    const [axis, dir] = btn.dataset.swim.split(':');
    const on = (e) => { e.preventDefault(); dive.touch[axis] = Number(dir); btn.classList.add('is-pressed'); };
    const off = () => { dive.touch[axis] = 0; btn.classList.remove('is-pressed'); };
    btn.addEventListener('pointerdown', on);
    btn.addEventListener('pointerup', off);
    btn.addEventListener('pointercancel', off);
    btn.addEventListener('pointerleave', off);
  });

  const _fwd = new THREE.Vector3(), _right = new THREE.Vector3(), _want = new THREE.Vector3(), _away = new THREE.Vector3();

  function updateDive(dt) {
    const f = ((keys['w'] || keys['arrowup']) ? 1 : 0) - ((keys['s'] || keys['arrowdown']) ? 1 : 0) + dive.touch.f + dive.wheel;
    const r = ((keys['d'] || keys['arrowright']) ? 1 : 0) - ((keys['a'] || keys['arrowleft']) ? 1 : 0);
    const u = ((keys[' '] || keys['e']) ? 1 : 0) - ((keys['shift'] || keys['q']) ? 1 : 0) + dive.touch.u;
    dive.wheel *= Math.exp(-dt * 3);   // scroll impulse fades out

    // swim where you look
    _fwd.set(-Math.sin(dive.yaw) * Math.cos(dive.pitch), Math.sin(dive.pitch), -Math.cos(dive.yaw) * Math.cos(dive.pitch));
    _right.set(Math.cos(dive.yaw), 0, -Math.sin(dive.yaw));
    _want.set(0, 0, 0).addScaledVector(_fwd, f).addScaledVector(_right, r);
    _want.y += u;
    if (_want.lengthSq() > 1) _want.normalize();
    _want.multiplyScalar(DIVE_SPEED);

    // water drag: ease towards the wanted velocity
    dive.vel.lerp(_want, 1 - Math.exp(-dt * 3.5));
    dive.pos.addScaledVector(dive.vel, dt);

    // stay inside the pool and below the surface
    dive.pos.x = Math.max(-BOUNDS, Math.min(BOUNDS, dive.pos.x));
    dive.pos.z = Math.max(-BOUNDS, Math.min(BOUNDS, dive.pos.z));
    dive.pos.y = Math.max(FLOOR, Math.min(CEILING, dive.pos.y));

    // don't swim through the vehicle
    if (botModel) {
      _away.copy(dive.pos).sub(botModel.position);
      const d = _away.length();
      if (d < botAvoidRadius) {
        _away.multiplyScalar(d > 1e-4 ? (botAvoidRadius - d) / d : 0);
        dive.pos.add(_away);
        dive.vel.multiplyScalar(0.5);
      }
    }

    // ripples above you when you swim near the surface
    if (dive.pos.y > -0.16 && dive.vel.lengthSq() > 0.002) {
      waterSimulation.addDrop(renderer, dive.pos.x, dive.pos.z, 0.03, 0.006);
    }

    applyDiveCamera();
  }

  // Drifting particles (marine snow) to sell the sense of water and motion
  const PARTICLES = window.matchMedia('(pointer: coarse)').matches ? 350 : 700;
  const particleGeo = new THREE.BufferGeometry();
  const particlePos = new Float32Array(PARTICLES * 3);
  const particleSpeed = new Float32Array(PARTICLES);
  for (let i = 0; i < PARTICLES; i++) {
    particlePos[i * 3] = Math.random() * 1.9 - 0.95;
    particlePos[i * 3 + 1] = -Math.random() * 0.98;
    particlePos[i * 3 + 2] = Math.random() * 1.9 - 0.95;
    particleSpeed[i] = 0.01 + Math.random() * 0.03;
  }
  particleGeo.setAttribute('position', new THREE.BufferAttribute(particlePos, 3));
  const particles = new THREE.Points(particleGeo, new THREE.PointsMaterial({
    color: 0xcff6ff,
    size: 0.006,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
  }));

  function updateParticles(dt, t) {
    for (let i = 0; i < PARTICLES; i++) {
      let y = particlePos[i * 3 + 1] + particleSpeed[i] * dt;
      if (y > -0.02) y = -0.98;
      particlePos[i * 3 + 1] = y;
      particlePos[i * 3] += Math.sin(t * 0.5 + i) * 0.0004;
    }
    particleGeo.attributes.position.needsUpdate = true;
  }

  // Gentle ambient ripples so the surface above is always alive
  let rippleClock = 0;

  // Mode switch: inside the pool (dive) or the original outside orbit view
  const modeBtn = document.getElementById('modeToggle');
  function setMode(next) {
    mode = next;
    document.body.dataset.mode = mode;
    if (mode === 'dive') {
      controls.enabled = false;
      applyDiveCamera();
    } else {
      controls.enabled = true;
      camera.up.set(0, 1, 0);
      camera.position.set(2.2, 2.5, 2.2);
      controls.target.set(0, 0, 0);
      camera.lookAt(0, 0.2, 0);
    }
    if (modeBtn) {
      modeBtn.textContent = mode === 'dive' ? 'Outside view' : 'Dive in';
      modeBtn.setAttribute('aria-pressed', mode === 'dive' ? 'false' : 'true');
    }
  }
  // This engine now only serves the outside view; "Dive in" opens the realistic dive viewer (dive.js)
  if (modeBtn) modeBtn.addEventListener('click', () => {
    const q = new URLSearchParams(window.location.search);
    q.delete('view');
    window.location.search = q.toString();
  });
  setMode('orbit');

  // Resize
  window.addEventListener('resize', () => {
    width = window.innerWidth;
    height = window.innerHeight;
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    controls.handleResize();
  });

  // Main rendering loop
  let lastTime = performance.now();
  function animate() {
    const now = performance.now();
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;
    const t = now / 1000;

    if (mode === 'dive') updateDive(dt);
    updateBotMovement();  // orbit mode: WASD steers the vehicle
    if (mode === 'dive') updateParticles(dt, t);

    rippleClock += dt;
    if (rippleClock > 0.25) {
      rippleClock = 0;
      waterSimulation.addDrop(renderer, Math.random() * 2 - 1, Math.random() * 2 - 1, 0.02, (Math.random() < 0.5 ? 1 : -1) * 0.006);
    }

    // the vehicle hovers in the water
    if (botModel && mode === 'dive') {
      botModel.position.set(botBase.x, botBase.y + Math.sin(t * 0.8) * 0.012, botBase.z);
    }

    const underwaterView = camera.position.y < 0;
    const fog = underwaterView ? FOG_DENSITY : 0;

    waterSimulation.stepSimulation(renderer);
    waterSimulation.updateNormals(renderer);

    const waterTexture = waterSimulation.texture.texture;

    caustics.update(renderer, waterTexture);

    const causticsTexture = caustics.texture.texture;

    // debug.draw(renderer, causticsTexture);

    renderer.setRenderTarget(null);
    renderer.setClearColor(underwaterView ? fogColor : bgcolor, 1);
    renderer.clear();

    // Render pool first
    pool.draw(renderer, waterTexture, causticsTexture, fog);

    // Disable depth write for water so bot shows through from above
    renderer.getContext().depthMask(false);
    water.draw(renderer, waterTexture, causticsTexture, fog);
    renderer.getContext().depthMask(true);

    // Render bot model last with caustics
    particles.visible = mode === 'dive';
    if (botScene) {
      botShaderMaterials.forEach((m) => {
        m.uniforms.causticTex.value = causticsTexture;
        m.uniforms.fogDensity.value = fog;
      });
      renderer.render(botScene, camera);
    }

    if (mode === 'orbit') controls.update();

    window.requestAnimationFrame(animate);
  }

  function onMouseMove(event) {
    if (mode !== 'orbit') return;
    const rect = canvas.getBoundingClientRect();

    mouse.x = (event.clientX - rect.left) * 2 / width - 1;
    mouse.y = - (event.clientY - rect.top) * 2 / height + 1;

    raycaster.setFromCamera(mouse, camera);

    const intersects = raycaster.intersectObject(targetmesh);

    for (let intersect of intersects) {
      waterSimulation.addDrop(renderer, intersect.point.x, intersect.point.z, 0.03, 0.04);
    }
  }

  const loaded = [waterSimulation.loaded, caustics.loaded, water.loaded, pool.loaded, debug.loaded];

  Promise.all(loaded).then(() => {
    canvas.addEventListener('mousemove', { handleEvent: onMouseMove });

    for (var i = 0; i < 20; i++) {
      waterSimulation.addDrop(
        renderer,
        Math.random() * 2 - 1, Math.random() * 2 - 1,
        0.03, (i & 1) ? 0.02 : -0.02
      );
    }

    animate();
  });


  // Create a scene for the bot model with proper lighting
  const botScene = new THREE.Scene();
  botScene.add(particles);
  const botShaderMaterials = [];
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
  botScene.add(ambientLight);
  const directionalLight = new THREE.DirectionalLight(0xffffff, 0.8);
  directionalLight.position.set(light[0] * 5, light[1] * 5, light[2] * 5);
  botScene.add(directionalLight);

  // Load and render the bot model (nebula or moses based on URL param)
  const gltfLoader = new THREE.GLTFLoader();
  const dracoLoader = new THREE.DRACOLoader();
  dracoLoader.setDecoderPath('https://cdn.jsdelivr.net/npm/three@v0.113.0/examples/js/libs/draco/gltf/');
  gltfLoader.setDRACOLoader(dracoLoader);
  let botModel = null;

  gltfLoader.load(modelFile, (gltf) => {
    console.log('✓ ' + modelName + ' model loaded from ' + modelFile);
    botModel = gltf.scene;

    // Remove any embedded camera nodes from GLTF so they don't break bounds or scene camera
    const camerasToRemove = [];
    botModel.traverse((child) => {
      if (child.isCamera) {
        camerasToRemove.push(child);
      }
    });
    camerasToRemove.forEach((cam) => {
      if (cam.parent) cam.parent.remove(cam);
    });

    botModel.traverse((child) => {
      if (child.isMesh) {
        // Ensure geometry has uv attribute so custom shader compiles cleanly
        if (child.geometry && !child.geometry.attributes.uv) {
          const count = child.geometry.attributes.position ? child.geometry.attributes.position.count : 0;
          child.geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
        }

        // Store original material properties
        const originalMaterial = child.material;

        // Check which textures are available
        const hasMap = !!(originalMaterial && originalMaterial.map);
        const hasNormalMap = !!(originalMaterial && originalMaterial.normalMap);
        const hasRoughnessMap = !!(originalMaterial && originalMaterial.roughnessMap);
        const hasMetalnessMap = !!(originalMaterial && originalMaterial.metalnessMap);

        // Create custom shader material that receives caustics AND preserves textures
        child.material = new THREE.ShaderMaterial({
          uniforms: {
            causticTex: { value: null },
            light: { value: new THREE.Vector3(light[0], light[1], light[2]) },
            // Use original textures if available
            map: { value: (originalMaterial && originalMaterial.map) || null },
            normalMap: { value: (originalMaterial && originalMaterial.normalMap) || null },
            roughnessMap: { value: (originalMaterial && originalMaterial.roughnessMap) || null },
            metalnessMap: { value: (originalMaterial && originalMaterial.metalnessMap) || null },
            // Boolean flags for texture availability
            hasMap: { value: hasMap },
            hasNormalMap: { value: hasNormalMap },
            hasRoughnessMap: { value: hasRoughnessMap },
            hasMetalnessMap: { value: hasMetalnessMap },
            fogDensity: { value: 0 },
            fogColor: { value: fogColor },
            // Fallback color values
            baseColor: { value: (originalMaterial && originalMaterial.color) ? originalMaterial.color : new THREE.Color(0.8, 0.8, 0.8) },
            metalness: { value: (originalMaterial && originalMaterial.metalness !== undefined) ? originalMaterial.metalness : 0.7 },
            roughness: { value: (originalMaterial && originalMaterial.roughness !== undefined) ? originalMaterial.roughness : 0.3 },
          },
          vertexShader: `
            varying vec3 vNormal;
            varying vec3 vPosition;
            varying vec3 vWorldPosition;
            varying vec2 vUv;
            
            void main() {
              vNormal = normalize(normalMatrix * normal);
              vPosition = position;
              vUv = uv;
              vec4 worldPosition = modelMatrix * vec4(position, 1.0);
              vWorldPosition = worldPosition.xyz;
              gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
          `,
          fragmentShader: `
            uniform sampler2D causticTex;
            uniform sampler2D map;
            uniform sampler2D normalMap;
            uniform sampler2D roughnessMap;
            uniform sampler2D metalnessMap;
            uniform bool hasMap;
            uniform bool hasNormalMap;
            uniform bool hasRoughnessMap;
            uniform bool hasMetalnessMap;
            uniform vec3 light;
            uniform vec3 baseColor;
            uniform float metalness;
            uniform float roughness;
            uniform float fogDensity;
            uniform vec3 fogColor;
            
            varying vec3 vNormal;
            varying vec3 vPosition;
            varying vec3 vWorldPosition;
            varying vec2 vUv;
            
            void main() {
              // Get base color from texture or fallback
              vec3 albedo = baseColor;
              if (hasMap) {
                albedo = texture2D(map, vUv).rgb;
              }
              
              // Get material properties from maps or fallbacks
              float metallic = metalness;
              if (hasMetalnessMap) {
                metallic = texture2D(metalnessMap, vUv).r;
              }
              
              float rough = roughness;
              if (hasRoughnessMap) {
                rough = texture2D(roughnessMap, vUv).r;
              }
              
              // Basic lighting
              vec3 normal = normalize(vNormal);
              if (hasNormalMap) {
                vec3 normalTex = texture2D(normalMap, vUv).rgb * 2.0 - 1.0;
                normal = normalize(vNormal + normalTex * 0.3);
              }
              
              vec3 lightDir = normalize(light);
              float diffuse = max(dot(normal, lightDir), 0.0);
              
              // Apply lighting to albedo
              vec3 color = albedo;
              color = mix(color * 0.5, color * 1.5, diffuse);
              
              // Add some metallic sheen
              vec3 viewDir = normalize(cameraPosition - vWorldPosition);
              vec3 reflectDir = reflect(-lightDir, normal);
              float spec = pow(max(dot(viewDir, reflectDir), 0.0), mix(8.0, 64.0, 1.0 - rough));
              color += vec3(spec) * metallic * 0.5;

              // Underwater: caustic light dancing on the vehicle, then haze with distance
              if (fogDensity > 0.0 && vWorldPosition.y < 0.0) {
                vec3 refracted = -refract(-lightDir, vec3(0.0, 1.0, 0.0), 1.0 / 1.333);
                vec2 cuv = 0.75 * (vWorldPosition.xz - vWorldPosition.y * refracted.xz / refracted.y) * 0.5 + 0.5;
                vec4 caustic = texture2D(causticTex, cuv);
                float up = max(0.0, dot(normal, refracted));
                color *= vec3(0.55, 0.9, 1.0);
                color += albedo * up * caustic.r * caustic.g * 1.6;
                float d = length(cameraPosition - vWorldPosition);
                color = mix(color, fogColor, 1.0 - exp(-d * fogDensity));
              }

              gl_FragColor = vec4(color, 1.0);
            }
          `,
        });

        child.material.needsUpdate = true;
        botShaderMaterials.push(child.material);
      }
    });

    // Fix orientation if the GLB is exported upside-down
    if (modelName === 'moses') {
      botModel.rotation.x = Math.PI;  // flip 180° around X-axis for Moses
    }

    // Scale and center the model precisely inside the pool
    const box = new THREE.Box3().setFromObject(botModel);
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z);
    const scale = 0.75 / Math.max(maxDim, 0.001);

    botModel.scale.set(scale, scale, scale);
    box.setFromObject(botModel);
    const center = box.getCenter(new THREE.Vector3());

    // Center geometry at origin and position in water
    botModel.position.x -= center.x;
    botModel.position.y -= center.y + 0.5;
    botModel.position.z -= center.z;
    botCenter.copy(botModel.position);
    botBase.copy(botModel.position);
    botAvoidRadius = Math.max(0.3, (maxDim * scale) * 0.62);

    botScene.add(botModel);
    loadUI.done();

    console.log('✓ ' + modelName + ' positioned cleanly in 3D pool');
  }, (progress) => {
    loadUI.progress(progress.loaded, progress.total);
  }, (error) => {
    console.error('Error loading ' + modelName + ':', error);
    loadUI.fail();
  });

  // Make nebula draggable with mouse
  let isDragging = false;
  let previousMousePosition = { x: 0, y: 0 };

  canvas.addEventListener('mousedown', (event) => {
    if (!botModel || mode !== 'orbit') return;
    const rect = canvas.getBoundingClientRect();
    mouse.x = (event.clientX - rect.left) * 2 / width - 1;
    mouse.y = - (event.clientY - rect.top) * 2 / height + 1;
    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObject(botModel, true);
    if (intersects.length > 0) {
      isDragging = true;
      controls.enabled = false;
      previousMousePosition = { x: event.clientX, y: event.clientY };
      canvas.style.cursor = 'grabbing';
    }
  });

  canvas.addEventListener('mousemove', (event) => {
    if (isDragging && botModel) {
      const deltaX = event.clientX - previousMousePosition.x;
      const deltaY = event.clientY - previousMousePosition.y;
      const moveFactor = 0.003;
      botCenter.z -= deltaY * moveFactor;
      const botRadius = 0.35;
      botCenter.z = Math.max(-1.0 + botRadius, Math.min(1.0 - botRadius, botCenter.z));
      botModel.position.copy(botCenter);
      waterSimulation.addDrop(renderer, botCenter.x, botCenter.z, 0.03, 0.02);
      previousMousePosition = { x: event.clientX, y: event.clientY };
    }
  });

  canvas.addEventListener('mouseup', () => {
    if (isDragging) {
      isDragging = false;
      controls.enabled = true;
      canvas.style.cursor = 'default';
    }

  });

});