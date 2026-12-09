import * as THREE from "three";

/**
 * The ClearShade sea: a container ship on a night passage, drawn with three.js.
 *
 * Everything is built in code (no model or texture files), so the scene ships with the bundle,
 * needs no extra network requests and stays inside the app's Content Security Policy.
 *
 * Axes: +X is the ship's heading, +Y is up, +Z is starboard. One unit is about five metres.
 */

export type SeaMode =
  /** Full backdrop with the ship: sign-in. */
  | "passage"
  /** Close view of the ship for a small round window: loading states. */
  | "porthole"
  /** The same sea with no ship in sight: not-found and empty pages. */
  | "open-sea";

export type SeaSceneOptions = {
  mode: SeaMode;
  /** Draw one still frame and stop, for people who ask for reduced motion. */
  still: boolean;
  /** Shifts the subject sideways, from -0.5 (left edge) to 0.5 (right edge). 0 centres it. */
  focusX?: number;
};

export type SeaSceneHandle = {
  resize(width: number, height: number): void;
  /** Pointer position from -1 to 1 on each axis; the camera leans a little towards it. */
  setPointer(x: number, y: number): void;
  setRunning(running: boolean): void;
  dispose(): void;
};

/* Colours repeat packages/ui/src/tokens.css so the scene and the interface read as one place. */
const C = {
  abyss: 0x04121f,
  horizon: 0x123f5a,
  deep: 0x031626,
  shallow: 0x0d4a63,
  foam: 0xe8f3f7,
  moon: 0xcfe6f2,
  beacon: 0xffb547,
  starboard: 0x3fe0a5,
  port: 0xff5d6c,
  hull: 0x2a5878,
  antifoul: 0x8a2a35,
  house: 0xdde8ee,
};

/** Container liveries, weighted towards the dull reds and blues of a real stack. */
const LIVERIES = [
  0x8f3a2e, 0x8f3a2e, 0x1f5f8a, 0x1f5f8a, 0xc9772b, 0x2f7a5e, 0x6d7780, 0xb9c4ca, 0x245a73, 0x9a2f45,
];

/** Direction x, direction z, steepness, wavelength. Kept gentle: a loaded ship in a moderate sea. */
const WAVES: [number, number, number, number][] = [
  [-1.0, 0.25, 0.07, 41],
  [-0.8, -0.55, 0.075, 25],
  [-0.35, 0.9, 0.07, 15],
  [-0.95, -0.1, 0.06, 9.5],
];
const GRAVITY = 2.0;
const SHIP_SPEED = 3.2;
const SHIP_LENGTH = 60;
const BEAM = 9;

const MOON_DIR = new THREE.Vector3(-0.62, 0.2, -0.76).normalize();

function waveHeight(x: number, z: number, time: number): number {
  let y = 0;
  for (const [dx, dz, steepness, wavelength] of WAVES) {
    const k = (2 * Math.PI) / wavelength;
    const len = Math.hypot(dx, dz);
    const phase = k * ((dx * (x + SHIP_SPEED * time) + dz * z) / len - Math.sqrt(GRAVITY / k) * time);
    y += (steepness / k) * Math.sin(phase);
  }
  return y;
}

/** The colour of the night sky in a direction. The sea uses it too, for reflections and for haze. */
const SKY_GLSL = /* glsl */ `
  vec3 skyColor(vec3 d, vec3 horizon, vec3 zenith, vec3 moonDir, vec3 moon) {
    float h = clamp(d.y, 0.0, 1.0);
    vec3 col = mix(horizon, zenith, pow(h, 0.42));
    col += horizon * 0.6 * exp(-h * 16.0);
    float m = max(dot(d, moonDir), 0.0);
    col += moon * (pow(m, 600.0) * 0.45 + pow(m, 24.0) * 0.1);
    return col;
  }
`;

const OCEAN_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uTravel;
  uniform vec4 uWaves[4];
  varying vec3 vWorld;
  varying vec2 vBase;

  void main() {
    vec3 p = position;
    vBase = p.xz;
    float fade = 1.0 - smoothstep(260.0, 620.0, length(p.xz));
    for (int i = 0; i < 4; i++) {
      vec4 w = uWaves[i];
      float k = 6.2831853 / w.w;
      vec2 d = normalize(w.xy);
      float f = k * (dot(d, vBase + vec2(uTravel, 0.0)) - sqrt(${GRAVITY.toFixed(1)} / k) * uTime);
      float a = (w.z / k) * fade;
      p.x += d.x * a * cos(f);
      p.y += a * sin(f);
      p.z += d.y * a * cos(f);
    }
    vWorld = p;
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  }
`;

const OCEAN_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uTravel;
  uniform vec4 uWaves[4];
  uniform vec3 uDeep;
  uniform vec3 uShallow;
  uniform vec3 uHorizon;
  uniform vec3 uZenith;
  uniform vec3 uMoonDir;
  uniform vec3 uMoon;
  uniform vec3 uFoam;
  uniform vec3 uCourse;
  uniform float uFog;
  uniform float uShip;
  varying vec3 vWorld;
  varying vec2 vBase;

  ${SKY_GLSL}
  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
  }

  void main() {
    // Surface normal from the same waves as the vertex stage, worked out per pixel so it stays crisp.
    float dist = length(cameraPosition - vWorld);
    float fade = 1.0 - smoothstep(260.0, 620.0, length(vBase));
    vec3 tangent = vec3(1.0, 0.0, 0.0);
    vec3 binormal = vec3(0.0, 0.0, 1.0);
    for (int i = 0; i < 4; i++) {
      vec4 w = uWaves[i];
      float k = 6.2831853 / w.w;
      vec2 d = normalize(w.xy);
      float f = k * (dot(d, vBase + vec2(uTravel, 0.0)) - sqrt(${GRAVITY.toFixed(1)} / k) * uTime);
      float s = w.z * fade;
      tangent += vec3(-d.x * d.x * s * sin(f), d.x * s * cos(f), -d.x * d.y * s * sin(f));
      binormal += vec3(-d.x * d.y * s * sin(f), d.y * s * cos(f), -d.y * d.y * s * sin(f));
    }
    vec3 N = normalize(cross(binormal, tangent));

    // Wind ripples: three layers of noise sliding over each other, finest near the camera.
    vec2 q = vBase + vec2(uTravel, 0.0);
    float close = 1.0 / (1.0 + dist * 0.007);
    vec2 r1 = vec2(noise(q * 0.6 + uTime * vec2(0.35, 0.21)), noise(q * 0.6 - uTime * vec2(0.27, 0.33) + 17.0)) - 0.5;
    vec2 r2 = vec2(noise(q * 1.9 - uTime * vec2(0.5, 0.3)), noise(q * 1.9 + uTime * vec2(0.42, 0.55) + 31.0)) - 0.5;
    vec2 r3 = vec2(noise(q * 5.3 + uTime * vec2(0.8, 0.6)), noise(q * 5.3 - uTime * vec2(0.7, 0.9) + 53.0)) - 0.5;
    vec2 ripple = r1 * 0.26 + r2 * 0.26 * close + r3 * 0.22 * close;
    N = normalize(N + vec3(ripple.x, 0.0, ripple.y));

    vec3 V = normalize(cameraPosition - vWorld);
    float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
    vec3 R = reflect(-V, N);
    R.y = abs(R.y);
    vec3 sky = skyColor(R, uHorizon, uZenith, uMoonDir, uMoon);
    vec3 body = mix(uDeep, uShallow, smoothstep(-0.5, 0.9, vWorld.y) * 0.5);
    vec3 col = mix(body, sky, fresnel);

    // Moon glitter: sharp sparkles on the ripples, strongest along the path towards the moon.
    float md = max(dot(R, uMoonDir), 0.0);
    col += uMoon * (pow(md, 900.0) * 3.6 + pow(md, 160.0) * 0.4);

    float foam = 0.0;
    if (uShip > 0.5) {
      float lx = vWorld.x;
      float lz = vWorld.z;

      // Wake: churned water astern, the two arms of the wake pattern, and the bow wave.
      float astern = -(lx + 27.0);
      float turbulence = noise(vec2(lx * 0.35 + uTravel * 0.35, lz * 0.6)) * 0.7 + noise(vec2(lx * 1.3 + uTravel * 1.3, lz * 1.9)) * 0.3;
      float behind = smoothstep(0.0, 6.0, astern);
      float churn = exp(-lz * lz * 0.05) * exp(-astern * 0.014) * behind;
      float arm = abs(lz) - (4.2 + astern * 0.34);
      float arms = exp(-arm * arm * 0.3) * exp(-astern * 0.01) * behind;
      float alongside = smoothstep(-30.0, -20.0, lx) * (1.0 - smoothstep(24.0, 33.0, lx));
      float side = exp(-pow(abs(lz) - 5.2, 2.0) * 1.1) * alongside * 0.5;
      float bow = exp(-(pow(lx - 29.5, 2.0) * 0.06 + lz * lz * 0.14));
      foam = clamp((churn * 0.95 + arms * 0.75 + side + bow * 0.85) * (0.4 + turbulence), 0.0, 1.0);

      // Light from the ship's own lamps on the water beside it.
      float pool = exp(-(pow(lx + 16.0, 2.0) * 0.0035 + lz * lz * 0.006));
      col += uCourse * pool * 0.05 * (0.6 + fresnel * 4.0);

      // The bridge display, laid on the water: range rings, the radar sweep and the plotted course.
      float range = length(vec2(lx, lz));
      float reach = smoothstep(300.0, 90.0, range) * smoothstep(36.0, 50.0, range);
      float toRing = abs(fract(range / 45.0 + 0.5) - 0.5) * 45.0;
      float ring = (1.0 - smoothstep(0.0, 0.22 + range * 0.0035, toRing)) * reach;
      float bearing = atan(lz, lx) / 6.2831853;
      float spoke = 1.0 - smoothstep(0.0, 0.0011 + 0.035 / range, abs(fract(bearing * 12.0 + 0.5) - 0.5) / 12.0);
      float ticks = spoke * (1.0 - smoothstep(1.5, 3.0, toRing)) * reach;
      float sweep = pow(fract(bearing + uTime * 0.045), 10.0) * reach;
      col += uMoon * (ring * 0.34 + ticks * 0.4 + sweep * 0.2);

      float ahead = smoothstep(36.0, 48.0, lx) * (1.0 - smoothstep(200.0, 420.0, lx));
      float line = 1.0 - smoothstep(0.0, 0.3 + lx * 0.004, abs(lz));
      float along = fract((lx + uTravel * 0.35) / 12.0);
      float dash = smoothstep(0.38, 0.44, along) * (1.0 - smoothstep(0.94, 1.0, along));
      col += uCourse * line * dash * ahead * 0.9;
    }
    // Whitecaps on the steepest crests.
    foam += smoothstep(0.55, 1.0, noise(q * 0.3 + uTime * 0.05) * smoothstep(0.45, 0.85, vWorld.y)) * 0.35;
    col = mix(col, uFoam * 0.5, clamp(foam, 0.0, 1.0) * 0.75);

    // Distant water fades into the sky's own colour at the horizon, so no edge shows.
    vec3 outward = normalize(vec3(-V.x, 0.0, -V.z));
    float fog = 1.0 - exp(-pow(dist * uFog, 2.0));
    col = mix(col, skyColor(outward, uHorizon, uZenith, uMoonDir, uMoon), fog);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 p = projectionMatrix * mat4(mat3(viewMatrix)) * vec4(position, 1.0);
    gl_Position = p.xyww;
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  uniform vec3 uHorizon;
  uniform vec3 uZenith;
  uniform vec3 uMoonDir;
  uniform vec3 uMoon;
  varying vec3 vDir;
  ${SKY_GLSL}
  void main() {
    vec3 d = normalize(vDir);
    vec3 col = skyColor(d, uHorizon, uZenith, uMoonDir, uMoon);
    col += uMoon * smoothstep(0.99955, 0.99975, dot(d, uMoonDir)) * 1.5;
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function glowTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.18, "rgba(255,255,255,0.55)");
    g.addColorStop(0.5, "rgba(255,255,255,0.12)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function nameTexture(): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 64;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "rgba(232,243,247,0.92)";
    ctx.font = '600 50px "Saira Variable", "Arial Narrow", sans-serif';
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.fillText("CLEARSHADE", 256, 34, 500);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Rows of cabin windows, most of them lit. Used as the glow map of the accommodation block. */
function windowTexture(columns: number, rows: number): THREE.Texture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, 256, 256);
    let seed = 99;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const cellW = 256 / columns;
    const cellH = 256 / rows;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const lit = random();
        if (lit < 0.22) continue;
        ctx.fillStyle = lit > 0.9 ? "#fff3d6" : "#ffb547";
        ctx.globalAlpha = 0.55 + random() * 0.45;
        ctx.fillRect(column * cellW + cellW * 0.22, row * cellH + cellH * 0.3, cellW * 0.56, cellH * 0.36);
      }
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function hullOutline(halfBeam: number): THREE.Shape {
  const s = new THREE.Shape();
  const stern = -SHIP_LENGTH / 2;
  const bow = SHIP_LENGTH / 2;
  s.moveTo(stern, -halfBeam * 0.86);
  s.lineTo(stern + 3, -halfBeam);
  s.lineTo(bow - 15, -halfBeam);
  s.bezierCurveTo(bow - 7, -halfBeam, bow - 2.5, -halfBeam * 0.35, bow, 0);
  s.bezierCurveTo(bow - 2.5, halfBeam * 0.35, bow - 7, halfBeam, bow - 15, halfBeam);
  s.lineTo(stern + 3, halfBeam);
  s.lineTo(stern, halfBeam * 0.86);
  s.closePath();
  return s;
}

/** Half the usable deck width at a point along the ship, so stacks follow the taper of the bow. */
function deckHalfWidth(x: number): number {
  const bow = SHIP_LENGTH / 2;
  if (x < bow - 15) return BEAM / 2;
  const t = (x - (bow - 15)) / 15;
  return (BEAM / 2) * Math.sqrt(Math.max(0, 1 - t * t));
}

function buildShip(glow: THREE.Texture, disposables: { dispose(): void }[]): THREE.Group {
  const ship = new THREE.Group();
  const track = <T extends { dispose(): void }>(item: T): T => {
    disposables.push(item);
    return item;
  };
  const standard = (color: number, extra: THREE.MeshStandardMaterialParameters = {}) =>
    track(new THREE.MeshStandardMaterial({ color, roughness: 0.72, metalness: 0.12, ...extra }));

  // Hull: red below the waterline, dark blue above, with a pale sheer line at deck level.
  const lower = track(
    new THREE.ExtrudeGeometry(hullOutline(BEAM / 2 - 0.12), {
      depth: 3.1,
      bevelEnabled: false,
      curveSegments: 20,
    }),
  );
  lower.rotateX(-Math.PI / 2).translate(0, -2.6, 0);
  ship.add(new THREE.Mesh(lower, standard(C.antifoul)));
  const upper = track(
    new THREE.ExtrudeGeometry(hullOutline(BEAM / 2), { depth: 3.2, bevelEnabled: false, curveSegments: 20 }),
  );
  upper.rotateX(-Math.PI / 2).translate(0, 0.5, 0);
  ship.add(new THREE.Mesh(upper, standard(C.hull, { roughness: 0.55, metalness: 0.3 })));
  const sheer = track(
    new THREE.ExtrudeGeometry(hullOutline(BEAM / 2 + 0.06), {
      depth: 0.22,
      bevelEnabled: false,
      curveSegments: 20,
    }),
  );
  sheer.rotateX(-Math.PI / 2).translate(0, 3.7, 0);
  ship.add(new THREE.Mesh(sheer, standard(0x9db7c4, { roughness: 0.5 })));

  // The ship's name on both sides of the bow.
  const nameMap = track(nameTexture());
  const nameMaterial = track(
    new THREE.MeshBasicMaterial({ map: nameMap, transparent: true, depthWrite: false, fog: true }),
  );
  const nameGeometry = track(new THREE.PlaneGeometry(11, 1.4));
  for (const side of [1, -1]) {
    const name = new THREE.Mesh(nameGeometry, nameMaterial);
    name.position.set(6, 2.3, side * (BEAM / 2 + 0.03));
    name.rotation.y = side === 1 ? 0 : Math.PI;
    ship.add(name);
  }

  // Accommodation block and bridge, aft. The window bands are lit from inside.
  const box = (w: number, h: number, d: number) => track(new THREE.BoxGeometry(w, h, d));
  const house = standard(C.house, { roughness: 0.6 });
  const lit = standard(0x2a1c05, { emissive: C.beacon, emissiveIntensity: 1.7 });
  const add = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material | THREE.Material[],
    x: number,
    y: number,
    z: number,
  ) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    ship.add(mesh);
    return mesh;
  };
  const houseX = -19;
  const windows = track(windowTexture(12, 5));
  const cabins = standard(C.house, {
    roughness: 0.6,
    emissive: 0xffffff,
    emissiveMap: windows,
    emissiveIntensity: 1.5,
  });
  // Box faces are ordered +x, -x, +y, -y, +z, -z: windows on the four walls, none on roof and floor.
  add(box(5.6, 8.6, 7.8), [cabins, cabins, house, house, cabins, cabins], houseX, 3.9 + 4.3, 0);
  // The bridge: wider than the block below it, with one unbroken band of lit glass.
  add(box(4.2, 1.7, 10.6), house, houseX + 0.9, 13.35, 0);
  add(box(4.26, 0.62, 10.66), lit, houseX + 0.9, 13.55, 0);
  add(box(4.6, 0.16, 11.0), house, houseX + 0.9, 14.28, 0);
  // Funnel in the company colour, with a dark cap.
  add(
    box(2.2, 4.2, 2.8),
    standard(C.beacon, { roughness: 0.5, emissive: C.beacon, emissiveIntensity: 0.18 }),
    houseX - 4.6,
    3.9 + 4.6,
    0,
  );
  add(box(2.3, 0.7, 2.9), standard(0x0c1a26), houseX - 4.6, 3.9 + 7.0, 0);
  // Radar mast on the bridge roof; the scanner turns.
  const mastMaterial = standard(0x9db7c4);
  add(track(new THREE.CylinderGeometry(0.09, 0.22, 3.4, 8)), mastMaterial, houseX + 0.9, 16.0, 0);
  add(box(1.5, 0.12, 0.5), mastMaterial, houseX + 1.2, 15.9, 0);
  const radar = add(box(0.16, 0.2, 2.6), mastMaterial, houseX + 1.5, 16.15, 0);
  ship.userData.radar = radar;
  // Forecastle and foremast.
  add(box(4.5, 1.1, 4.4), standard(C.hull), 26.0, 3.9 + 0.55, 0);
  add(track(new THREE.CylinderGeometry(0.08, 0.14, 5.2, 8)), mastMaterial, 26.6, 3.9 + 3.6, 0);

  // Container stacks: bays along the deck, each slot stacked to its own height.
  const cell = { length: 4.5, width: 1.26, height: 1.3, gap: 0.1 };
  const slots: { x: number; y: number; z: number; color: number }[] = [];
  let seed = 20261209;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const bays: number[] = [];
  for (let x = -13.2; x <= 22; x += cell.length + 0.55) bays.push(x);
  bays.push(-26.6);
  for (const x of bays) {
    const usable = Math.min(deckHalfWidth(x + cell.length / 2), deckHalfWidth(x - cell.length / 2)) - 0.25;
    const across = Math.max(0, Math.floor((usable * 2) / (cell.width + cell.gap)));
    const aft = x < houseX;
    const bayHeight = aft ? 3 : 4 + Math.floor(random() * 3);
    for (let i = 0; i < across; i++) {
      const z = (i - (across - 1) / 2) * (cell.width + cell.gap);
      const tiers = Math.max(2, bayHeight - (random() < 0.3 ? 1 : 0) - (random() < 0.12 ? 1 : 0));
      for (let tier = 0; tier < tiers; tier++) {
        const color = LIVERIES[Math.floor(random() * LIVERIES.length)] ?? LIVERIES[0]!;
        slots.push({ x, y: 3.92 + cell.height / 2 + tier * (cell.height + 0.03), z, color });
      }
    }
  }
  const containerGeometry = box(cell.length, cell.height, cell.width);
  const containers = new THREE.InstancedMesh(
    containerGeometry,
    standard(0xffffff, { roughness: 0.8, metalness: 0.05 }),
    slots.length,
  );
  const matrix = new THREE.Matrix4();
  const tint = new THREE.Color();
  slots.forEach((slot, index) => {
    matrix.makeTranslation(slot.x, slot.y, slot.z);
    containers.setMatrixAt(index, matrix);
    containers.setColorAt(index, tint.setHex(slot.color));
  });
  containers.instanceMatrix.needsUpdate = true;
  if (containers.instanceColor) containers.instanceColor.needsUpdate = true;
  ship.add(containers);

  // Navigation lights: red to port, green to starboard, white at the masthead, foremast and stern.
  const lamp = (color: number, x: number, y: number, z: number, size: number) => {
    const material = track(
      new THREE.SpriteMaterial({
        map: glow,
        color,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        transparent: true,
        fog: false,
      }),
    );
    const sprite = new THREE.Sprite(material);
    sprite.position.set(x, y, z);
    sprite.scale.setScalar(size);
    ship.add(sprite);
  };
  lamp(C.port, houseX + 2.4, 13.4, -5.6, 5);
  lamp(C.starboard, houseX + 2.4, 13.4, 5.6, 5);
  lamp(C.foam, houseX + 0.9, 17.9, 0, 6);
  lamp(C.foam, 26.6, 10.2, 0, 4.5);
  lamp(C.foam, -29.6, 5.2, 0, 3.5);
  lamp(C.beacon, houseX + 3.2, 12.4, 0, 13);

  // Deck floodlights wash the stacks in amber, strongest by the bridge.
  for (const [x, y, power, reach] of [
    [houseX + 5.5, 15.5, 300, 48],
    [4, 14, 120, 34],
    [-27, 9, 60, 20],
  ] as const) {
    const flood = new THREE.PointLight(C.beacon, power, reach, 1.7);
    flood.position.set(x, y, 0);
    ship.add(flood);
  }
  const bowLight = new THREE.PointLight(C.moon, 50, 28, 1.8);
  bowLight.position.set(24, 11, 0);
  ship.add(bowLight);

  return ship;
}

const CAMERAS: Record<
  SeaMode,
  { position: [number, number, number]; target: [number, number, number]; fov: number }
> = {
  passage: { position: [108, 11, 64], target: [8, 4.5, 0], fov: 30 },
  porthole: { position: [50, 9, 62], target: [-1, 6.5, 0], fov: 35 },
  "open-sea": { position: [108, 11, 64], target: [8, 2, 0], fov: 30 },
};

/**
 * Starts the scene on a canvas. Throws if the browser cannot give a WebGL context; callers show a
 * still fallback in that case.
 */
export function createSeaScene(canvas: HTMLCanvasElement, options: SeaSceneOptions): SeaSceneHandle {
  const { mode, still } = options;
  const hasShip = mode !== "open-sea";
  const small = mode === "porthole";
  const disposables: { dispose(): void }[] = [];

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  let pixelRatio = Math.min(window.devicePixelRatio || 1, small ? 2 : 1.6);
  renderer.setPixelRatio(pixelRatio);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  const fogDensity = 0.0034;
  scene.fog = new THREE.FogExp2(C.horizon, fogDensity);

  const view = CAMERAS[mode];
  const camera = new THREE.PerspectiveCamera(view.fov, 1, 0.5, 2400);
  const home = new THREE.Vector3(...view.position);
  const target = new THREE.Vector3(...view.target);

  const skyUniforms = {
    uHorizon: { value: new THREE.Color(C.horizon) },
    uZenith: { value: new THREE.Color(C.abyss) },
    uMoonDir: { value: MOON_DIR },
    uMoon: { value: new THREE.Color(C.moon) },
  };

  // Sky: a gradient dome with the moon, drawn behind everything.
  const skyGeometry = new THREE.SphereGeometry(1, 32, 16);
  const skyMaterial = new THREE.ShaderMaterial({
    uniforms: skyUniforms,
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
  });
  const sky = new THREE.Mesh(skyGeometry, skyMaterial);
  sky.renderOrder = -2;
  sky.frustumCulled = false;
  scene.add(sky);
  disposables.push(skyGeometry, skyMaterial);

  // Stars: more of them high up, none below the haze.
  const starCount = small ? 260 : 900;
  const starPositions = new Float32Array(starCount * 3);
  let s = 7;
  const rand = () => {
    s = (s * 1103515245 + 12345) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < starCount; i++) {
    const azimuth = rand() * Math.PI * 2;
    const elevation = Math.asin(0.07 + rand() * 0.9);
    starPositions[i * 3] = Math.cos(elevation) * Math.cos(azimuth) * 1500;
    starPositions[i * 3 + 1] = Math.sin(elevation) * 1500;
    starPositions[i * 3 + 2] = Math.cos(elevation) * Math.sin(azimuth) * 1500;
  }
  const starGeometry = new THREE.BufferGeometry();
  starGeometry.setAttribute("position", new THREE.BufferAttribute(starPositions, 3));
  const starMaterial = new THREE.PointsMaterial({
    color: C.foam,
    size: 1.5,
    sizeAttenuation: false,
    transparent: true,
    opacity: 0.7,
    fog: false,
    depthWrite: false,
  });
  const stars = new THREE.Points(starGeometry, starMaterial);
  stars.renderOrder = -1;
  scene.add(stars);
  disposables.push(starGeometry, starMaterial);

  // Sea: one grid, fine near the ship and coarse towards the horizon.
  const segments = small ? 150 : 300;
  const extent = small ? 520 : 1500;
  const seaGeometry = new THREE.PlaneGeometry(2, 2, segments, segments);
  seaGeometry.rotateX(-Math.PI / 2);
  const positions = seaGeometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < positions.count; i++) {
    const u = positions.getX(i);
    const v = positions.getZ(i);
    positions.setXYZ(
      i,
      Math.sign(u) * Math.pow(Math.abs(u), 2.4) * extent + 26,
      0,
      Math.sign(v) * Math.pow(Math.abs(v), 2.4) * extent + 20,
    );
  }
  positions.needsUpdate = true;
  const seaUniforms = {
    uTime: { value: 0 },
    uTravel: { value: 0 },
    uWaves: { value: WAVES.map((w) => new THREE.Vector4(...w)) },
    uDeep: { value: new THREE.Color(C.deep) },
    uShallow: { value: new THREE.Color(C.shallow) },
    uHorizon: skyUniforms.uHorizon,
    uZenith: skyUniforms.uZenith,
    uMoonDir: skyUniforms.uMoonDir,
    uMoon: skyUniforms.uMoon,
    uFoam: { value: new THREE.Color(C.foam) },
    uCourse: { value: new THREE.Color(C.beacon) },
    uFog: { value: fogDensity },
    uShip: { value: hasShip ? 1 : 0 },
  };
  const seaMaterial = new THREE.ShaderMaterial({
    uniforms: seaUniforms,
    vertexShader: OCEAN_VERTEX,
    fragmentShader: OCEAN_FRAGMENT,
  });
  const sea = new THREE.Mesh(seaGeometry, seaMaterial);
  sea.frustumCulled = false;
  scene.add(sea);
  disposables.push(seaGeometry, seaMaterial);

  // Moonlight, and a little fill from the sky so the shadow side of the hull still reads.
  const moonLight = new THREE.DirectionalLight(C.moon, 1.5);
  moonLight.position.copy(MOON_DIR).multiplyScalar(100);
  scene.add(moonLight);
  scene.add(new THREE.HemisphereLight(0x6f9fc0, 0x0a2134, 2.2));
  const keyFill = new THREE.DirectionalLight(0x8fb8e8, 1.1);
  keyFill.position.set(60, 30, 70);
  scene.add(keyFill);

  const glow = glowTexture();
  disposables.push(glow);

  // Far-off traffic and shore lights sit on the horizon and give the sea its depth.
  const distant: [number, number, number, number][] = [
    [-520, -260, C.beacon, 9],
    [-560, -120, C.foam, 6],
    [-430, -470, C.port, 6],
    [-610, 60, C.beacon, 7],
    [-300, -600, C.foam, 5],
    [-640, -330, C.starboard, 5],
  ];
  for (const [x, z, color, size] of distant) {
    const material = new THREE.SpriteMaterial({
      map: glow,
      color,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      fog: false,
      opacity: 0.75,
    });
    const sprite = new THREE.Sprite(material);
    sprite.position.set(x, 2.5, z);
    sprite.scale.setScalar(size * 2.4);
    scene.add(sprite);
    disposables.push(material);
  }

  const ship = hasShip ? buildShip(glow, disposables) : null;
  if (ship) scene.add(ship);
  const radar = ship?.userData.radar as THREE.Object3D | undefined;

  let width = 1;
  let height = 1;
  const pointer = new THREE.Vector2();
  const lean = new THREE.Vector2();
  const offset = new THREE.Vector3();

  function frame(time: number) {
    seaUniforms.uTime.value = time;
    seaUniforms.uTravel.value = time * SHIP_SPEED;

    if (ship) {
      const half = SHIP_LENGTH * 0.42;
      const bow = waveHeight(half, 0, time);
      const stern = waveHeight(-half, 0, time);
      const toPort = waveHeight(0, -BEAM, time);
      const toStarboard = waveHeight(0, BEAM, time);
      const mid = waveHeight(0, 0, time);
      ship.position.y = (bow + stern + mid * 2) * 0.25 * 0.45 - 0.15;
      ship.rotation.z = Math.atan2(bow - stern, half * 2) * 0.55;
      ship.rotation.x = Math.atan2(toStarboard - toPort, BEAM * 2) * 0.5 + Math.sin(time * 0.42) * 0.012;
      if (radar) radar.rotation.y = time * 2.4;
    }

    // The camera drifts in a slow arc and leans towards the pointer.
    lean.lerp(pointer, 0.04);
    const drift = still ? 0 : Math.sin(time * 0.07) * 0.07;
    offset.copy(home).sub(target);
    offset.applyAxisAngle(THREE.Object3D.DEFAULT_UP, drift + lean.x * 0.07);
    camera.position.copy(target).add(offset);
    camera.position.y = Math.max(2.6, home.y - lean.y * 2.2 + (still ? 0 : Math.sin(time * 0.31) * 0.35));
    camera.lookAt(target);
    sky.position.copy(camera.position);
    renderer.render(scene, camera);
  }

  let raf = 0;
  let running = false;
  const started = performance.now();
  // A still frame is taken a few seconds in, when the wake and the swell look their best.
  const clock = () => (still ? 7.5 : (performance.now() - started) / 1000 + 7.5);

  // On a machine that cannot keep up, draw fewer pixels rather than stutter: when most of the last
  // 45 frames took longer than 30 ms, the resolution drops a step, down to a floor.
  let lastFrameAt = 0;
  let counted = 0;
  let slow = 0;
  const loop = (now: number) => {
    const elapsed = now - lastFrameAt;
    // A long gap is a hidden tab or a paused scene, not a slow frame.
    if (lastFrameAt !== 0 && elapsed < 250) {
      counted++;
      if (elapsed > 30) slow++;
      if (counted === 45) {
        if (slow > 30 && pixelRatio > 0.6) {
          pixelRatio = Math.max(0.6, pixelRatio * 0.75);
          renderer.setPixelRatio(pixelRatio);
          renderer.setSize(width, height, false);
        }
        counted = 0;
        slow = 0;
      }
    }
    lastFrameAt = now;
    frame(clock());
    raf = requestAnimationFrame(loop);
  };

  return {
    resize(nextWidth, nextHeight) {
      width = Math.max(1, nextWidth);
      height = Math.max(1, nextHeight);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      if (small) {
        camera.fov = view.fov;
      } else {
        // A wide, short strip zooms in so the ship does not shrink to a dot; a tall, narrow screen
        // widens the view so the whole ship stays in frame.
        const zoomed = view.fov * (camera.aspect > 2.4 ? Math.pow(2.4 / camera.aspect, 0.85) : 1);
        const keepsShipInView = THREE.MathUtils.radToDeg(
          2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(19)) / camera.aspect),
        );
        camera.fov = Math.max(zoomed, Math.min(75, keepsShipInView));
      }
      // The sideways shift makes room for a column of text; a narrow view has no room to give.
      const shift = (options.focusX ?? 0) * THREE.MathUtils.clamp((camera.aspect - 1) / 0.8, 0, 1);
      if (shift !== 0) camera.setViewOffset(width, height, -shift * width, 0, width, height);
      else camera.clearViewOffset();
      camera.updateProjectionMatrix();
      if (!running) frame(clock());
    },
    setPointer(x, y) {
      pointer.set(x, y);
    },
    setRunning(next) {
      if (still || next === running) return;
      running = next;
      if (running) {
        lastFrameAt = 0;
        raf = requestAnimationFrame(loop);
      } else {
        cancelAnimationFrame(raf);
      }
    },
    dispose() {
      cancelAnimationFrame(raf);
      running = false;
      for (const item of disposables) item.dispose();
      renderer.dispose();
    },
  };
}
