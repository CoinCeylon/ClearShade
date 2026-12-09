/*
 * A photograph of the sea that moves.
 *
 * One fragment shader redraws the photograph every frame with: depth (the view shifts a little
 * with the pointer, near water more than far water, the ship as one solid body), a ship that
 * heaves and rolls on its own, water that drifts and glitters, stars that twinkle, mist on the
 * horizon and lamps that waver. Nothing here invents content: every pixel comes from the
 * photograph, moved or brightened.
 *
 * Plain WebGL 2, no library. All positions are fractions of the photograph: x from the left,
 * y from the top.
 */

export type PhotoScene = {
  /** Address of the photograph. */
  photo: string;
  /** Pixel size of the photograph. */
  size: readonly [number, number];
  /** Where the horizon is, from the top. */
  horizon: number;
  /** The ship in the photograph, when there is one. */
  ship?: {
    /** Address of a greyscale image of the same shape as the photograph: white where the ship is. */
    mask: string;
    /** The point the ship rolls about. */
    pivot: readonly [number, number];
    /**
     * How near the ship's waterline is at the left and right edges of the photograph:
     * 0 at the horizon, 1 at the bottom edge. Two equal numbers for a ship seen side-on.
     */
    nearness: readonly [number, number];
    /** How far it rises and falls, as a fraction of the photograph's height. */
    heave: number;
    /** How far it rolls, in radians. */
    roll: number;
  };
  /** The way the water appears to drift, and how fast. */
  flow: readonly [number, number];
  /** Lamps that glow and waver, four at most. `radius` is a fraction of the photograph's height. */
  lamps?: readonly {
    at: readonly [number, number];
    radius: number;
    color: readonly [number, number, number];
  }[];
};

export type PhotoFraming = {
  /** Which point of the photograph stays in view when it is cropped: CSS `object-position`. */
  focus: readonly [number, number];
  /** Enlargement about that point. At least 1.04, which leaves room for the view to shift. */
  zoom: number;
  /** Sways the whole view, as seen from another vessel. 0 for none. */
  sway?: number;
};

export type LivingPhotoHandle = {
  resize(width: number, height: number): void;
  /** Pointer position across the window, each axis from -1 to 1. */
  setPointer(x: number, y: number): void;
  setRunning(running: boolean): void;
  dispose(): void;
};

const VERTEX = /* glsl */ `#version 300 es
out vec2 vP;
void main() {
  // One triangle that covers the canvas. vP runs 0..1 across and 0..1 down.
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vP = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

in vec2 vP;
out vec4 outColor;

uniform sampler2D uPhoto;
uniform sampler2D uMask;
uniform vec2 uBox;
uniform vec2 uImage;
uniform vec2 uFocus;
uniform float uZoom;
uniform float uSway;
uniform float uTime;
uniform vec2 uLean;
uniform float uHorizon;
uniform float uHasShip;
uniform vec2 uPivot;
uniform vec2 uNearness;
uniform float uHeave;
uniform float uRoll;
uniform vec2 uFlow;
uniform vec4 uLamps[4];
uniform vec3 uLampColors[4];

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float fbm(vec2 p) {
  float sum = 0.0;
  float gain = 0.5;
  for (int i = 0; i < 3; i++) {
    sum += gain * noise(p);
    p = p * 2.03 + 11.7;
    gain *= 0.5;
  }
  return sum;
}

void main() {
  float boxAspect = uBox.x / uBox.y;
  float aspect = uImage.x / uImage.y;

  // A view from another vessel sways as a whole.
  vec2 p = vP;
  if (uSway > 0.0) {
    float angle = sin(uTime * 0.5) * 0.022 * uSway;
    vec2 c = (p - 0.5) * vec2(boxAspect, 1.0);
    c = mat2(cos(angle), -sin(angle), sin(angle), cos(angle)) * c;
    p = c / vec2(boxAspect, 1.0) + 0.5 + vec2(0.0, sin(uTime * 0.37) * 0.014 * uSway);
  }

  // The photograph covers the box, cropped about the focus point, exactly as CSS object-fit
  // "cover" with object-position does, so the still picture underneath lines up.
  float cover = max(uBox.x / uImage.x, uBox.y / uImage.y) * uZoom;
  vec2 shown = uBox / (uImage * cover);
  vec2 q = (1.0 - shown) * uFocus + p * shown;

  // Depth. The sea is a plane: the further below the horizon, the nearer. The ship is one body.
  float ship = uHasShip * texture(uMask, q).r;
  float below = q.y - uHorizon;
  float isSea = smoothstep(0.0, 0.01, below);
  float near = clamp(below / (1.0 - uHorizon), 0.0, 1.0);
  float depth = mix(0.1, mix(0.22, 1.0, near), isSea);
  depth = mix(depth, mix(0.22, 1.0, mix(uNearness.x, uNearness.y, q.x)), ship);
  q -= uLean * depth;

  // The ship heaves and rolls about its pivot.
  float heave = (sin(uTime * 0.62) + 0.5 * sin(uTime * 0.37 + 1.3)) * uHeave;
  float roll = sin(uTime * 0.45 + 0.6) * uRoll;
  vec2 arm = (q - uPivot) * vec2(aspect, 1.0);
  vec2 moved = uPivot + vec2(heave * 0.3, heave)
    + vec2(arm.x * cos(roll) - arm.y * sin(roll), arm.x * sin(roll) + arm.y * cos(roll)) / vec2(aspect, 1.0);
  q = mix(q, moved, ship);

  // The water drifts. Its pattern is laid out in perspective: small at the horizon, large up close.
  // (Depth below the horizon is held at zero in the sky, where there is no water to lay out.)
  float water = isSea * (1.0 - ship);
  float under = max(below, 0.0);
  float calm = smoothstep(0.0, 0.07, under);
  vec2 w = vec2(q.x * aspect * 3.0 / (under + 0.07), 8.0 * log(under + 0.03));
  vec2 drift = -uFlow * uTime;
  vec2 push = vec2(fbm(w + drift), fbm(w + drift + 31.7)) - 0.5;
  q += push * water * calm * mix(0.0012, 0.0042, near);

  vec3 color = texture(uPhoto, q).rgb;
  float light = dot(color, vec3(0.299, 0.587, 0.114));

  // Light on the water comes and goes, and the brightest of it sparkles.
  float swell = noise(w * 2.6 + drift * 1.9 + 5.0);
  color *= 1.0 + water * calm * smoothstep(0.1, 0.42, light) * (swell - 0.5) * 0.6;
  float glint = pow(noise(w * 6.5 + drift * 3.3), 9.0);
  color += water * calm * smoothstep(0.16, 0.45, light) * glint * vec3(0.5, 0.64, 0.8) * 0.9;

  // Stars, only where the sky is dark and clear.
  float clearSky = (1.0 - isSea) * (1.0 - ship) * (1.0 - smoothstep(0.035, 0.11, light))
    * smoothstep(0.02, 0.1, -below);
  vec2 grid = q * vec2(aspect, 1.0) * 84.0;
  vec2 cell = floor(grid);
  float pick = hash(cell);
  if (pick > 0.94) {
    vec2 at = (vec2(hash(cell + 3.1), hash(cell + 7.7)) - 0.5) * 0.7;
    float twinkle = 0.5 + 0.5 * sin(uTime * (0.7 + 2.2 * hash(cell + 1.3)) + 40.0 * pick);
    float star = smoothstep(0.1, 0.0, length(fract(grid) - 0.5 - at));
    color += clearSky * star * twinkle * (pick - 0.94) / 0.06 * vec3(0.7, 0.82, 1.0) * 0.6;
  }

  // Mist drifts along the horizon.
  float band = exp(-pow(below / 0.045, 2.0)) * (1.0 - ship);
  color += band * fbm(vec2(q.x * 5.0 - uTime * 0.012, q.y * 30.0)) * vec3(0.03, 0.045, 0.065);

  // Lamps on board waver.
  for (int i = 0; i < 4; i++) {
    vec4 lamp = uLamps[i];
    if (lamp.z > 0.0) {
      vec2 away = (q - lamp.xy) * vec2(aspect, 1.0);
      float glow = exp(-dot(away, away) / (lamp.z * lamp.z));
      float waver = 0.55 + 0.45 * sin(uTime * (1.1 + 0.37 * float(i)) + lamp.w) * sin(uTime * 0.23 + lamp.w * 2.0);
      color += uLampColors[i] * glow * waver;
    }
  }

  // Darker corners, and a fine grain that also hides the banding of a dark sky.
  vec2 corner = vP - 0.5;
  color *= 1.0 - dot(corner, corner) * 0.3;
  color += (hash(gl_FragCoord.xy + fract(uTime) * 91.7) - 0.5) * 0.026;

  outColor = vec4(color, 1.0);
}`;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Could not load ${url}`));
    image.src = url;
  });
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("WebGL could not create a shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "";
    gl.deleteShader(shader);
    throw new Error(`Shader did not compile: ${log}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram();
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? "";
    gl.deleteProgram(program);
    throw new Error(`Shader program did not link: ${log}`);
  }
  return program;
}

function texture(gl: WebGL2RenderingContext, source: TexImageSource | null, mipmaps: boolean): WebGLTexture {
  const made = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, made);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  if (source) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  } else {
    // No ship: a single black pixel stands in for the mask.
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]),
    );
  }
  if (mipmaps) gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return made;
}

/**
 * Starts drawing `scene` on `canvas`. Resolves once the photograph is loaded and the first frame can
 * be drawn; rejects when WebGL 2 is not available or an image fails to load. The caller keeps a
 * plain picture underneath for both cases.
 */
export async function createLivingPhoto(
  canvas: HTMLCanvasElement,
  scene: PhotoScene,
  framing: PhotoFraming,
): Promise<LivingPhotoHandle> {
  const context = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!context) throw new Error("WebGL 2 is not available");
  const gl: WebGL2RenderingContext = context;

  const [photo, mask] = await Promise.all([
    loadImage(scene.photo),
    scene.ship ? loadImage(scene.ship.mask) : Promise.resolve(null),
  ]);

  const program = link(gl);
  const vertexArray = gl.createVertexArray();
  const photoTexture = texture(gl, photo, true);
  const maskTexture = texture(gl, mask, false);

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const at = {
    photo: uniform("uPhoto"),
    mask: uniform("uMask"),
    box: uniform("uBox"),
    image: uniform("uImage"),
    focus: uniform("uFocus"),
    zoom: uniform("uZoom"),
    sway: uniform("uSway"),
    time: uniform("uTime"),
    lean: uniform("uLean"),
    horizon: uniform("uHorizon"),
    hasShip: uniform("uHasShip"),
    pivot: uniform("uPivot"),
    nearness: uniform("uNearness"),
    heave: uniform("uHeave"),
    roll: uniform("uRoll"),
    flow: uniform("uFlow"),
    lamps: uniform("uLamps"),
    lampColors: uniform("uLampColors"),
  };

  const lamps = new Float32Array(16);
  const lampColors = new Float32Array(12);
  (scene.lamps ?? []).slice(0, 4).forEach((lamp, index) => {
    // The fourth number sets each lamp wavering out of step with the others.
    lamps.set([lamp.at[0], lamp.at[1], lamp.radius, index * 1.7 + 0.4], index * 4);
    lampColors.set(lamp.color, index * 3);
  });

  const small = Math.min(window.innerWidth, window.innerHeight) < 600;
  let pixelRatio = Math.min(window.devicePixelRatio || 1, small ? 2 : 1.5);
  let width = 1;
  let height = 1;
  const pointer = { x: 0, y: 0 };
  const lean = { x: 0, y: 0 };

  function fit() {
    canvas.width = Math.max(1, Math.round(width * pixelRatio));
    canvas.height = Math.max(1, Math.round(height * pixelRatio));
  }

  function draw(time: number) {
    // The view follows the pointer slowly, and drifts a little by itself.
    lean.x += (pointer.x - lean.x) * 0.04;
    lean.y += (pointer.y - lean.y) * 0.04;

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(program);
    gl.bindVertexArray(vertexArray);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, photoTexture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, maskTexture);

    gl.uniform1i(at.photo, 0);
    gl.uniform1i(at.mask, 1);
    gl.uniform2f(at.box, canvas.width, canvas.height);
    gl.uniform2f(at.image, scene.size[0], scene.size[1]);
    gl.uniform2f(at.focus, framing.focus[0], framing.focus[1]);
    gl.uniform1f(at.zoom, framing.zoom);
    gl.uniform1f(at.sway, framing.sway ?? 0);
    gl.uniform1f(at.time, time);
    gl.uniform2f(
      at.lean,
      lean.x * 0.0065 + Math.sin(time * 0.11) * 0.0032,
      lean.y * 0.0035 + Math.sin(time * 0.083 + 1) * 0.0016,
    );
    gl.uniform1f(at.horizon, scene.horizon);
    gl.uniform1f(at.hasShip, scene.ship ? 1 : 0);
    gl.uniform2f(at.pivot, scene.ship?.pivot[0] ?? 0.5, scene.ship?.pivot[1] ?? 0.5);
    gl.uniform2f(at.nearness, scene.ship?.nearness[0] ?? 0, scene.ship?.nearness[1] ?? 0);
    gl.uniform1f(at.heave, scene.ship?.heave ?? 0);
    gl.uniform1f(at.roll, scene.ship?.roll ?? 0);
    gl.uniform2f(at.flow, scene.flow[0], scene.flow[1]);
    gl.uniform4fv(at.lamps, lamps);
    gl.uniform3fv(at.lampColors, lampColors);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  let raf = 0;
  let running = false;
  const started = performance.now();
  const clock = () => (performance.now() - started) / 1000;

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
        if (slow > 30 && pixelRatio > 0.75) {
          pixelRatio = Math.max(0.75, pixelRatio * 0.75);
          fit();
        }
        counted = 0;
        slow = 0;
      }
    }
    lastFrameAt = now;
    draw(clock());
    raf = requestAnimationFrame(loop);
  };

  return {
    resize(nextWidth, nextHeight) {
      width = Math.max(1, nextWidth);
      height = Math.max(1, nextHeight);
      fit();
      if (!running) draw(clock());
    },
    setPointer(x, y) {
      pointer.x = x;
      pointer.y = y;
    },
    setRunning(next) {
      if (next === running) return;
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
      gl.deleteTexture(photoTexture);
      gl.deleteTexture(maskTexture);
      gl.deleteVertexArray(vertexArray);
      gl.deleteProgram(program);
    },
  };
}
