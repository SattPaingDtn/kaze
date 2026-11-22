import { AdditiveBlending, Color, DoubleSide, ShaderMaterial } from "three";

/**
 * X-RAY MATERIAL — custom GLSL.
 *
 * Fresnel = how "edge-on" a surface is to the camera. Surfaces facing us are
 * transparent, silhouettes glow. A scan band (uSweep) travels along the car's
 * length driven by uTime from JavaScript.
 *
 *   uniforms  : JS → GPU, same for every vertex/pixel (uTime, uOpacity…)
 *   attributes: per-vertex data from the GLB (position, normal)
 *   varyings  : vertex shader → fragment shader, interpolated per pixel
 */
export function createXrayMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
      uSweep: { value: 0 },
      uColor: { value: new Color("#5fe3ff") },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vViewDir;
      varying vec3 vWorldPos;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vec4 mvPos = viewMatrix * worldPos;
        vWorldPos = worldPos.xyz;
        vNormal = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uOpacity;
      uniform float uSweep;
      uniform vec3 uColor;
      varying vec3 vNormal;
      varying vec3 vViewDir;
      varying vec3 vWorldPos;
      void main() {
        float fresnel = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewDir))), 2.2);
        float band = smoothstep(0.12, 0.0, abs(vWorldPos.z - uSweep));
        float lines = smoothstep(0.92, 1.0, fract(vWorldPos.y * 28.0 - uTime * 0.35)) * 0.3;
        vec3 color = uColor * (0.25 + fresnel) + vec3(band * 0.4);
        // Additive blending stacks every overlapping layer (body + interior + glass),
        // so keep per-layer alpha low and let the silhouettes do the work.
        float alpha = (0.008 + fresnel * 0.22 + lines * fresnel * 0.5 + band * 0.08) * uOpacity;
        gl_FragColor = vec4(color, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
  });
}

/**
 * STUDIO FLOOR — radial fade into the background + a fine grid that scrolls
 * with uTravel (accumulated in JS from wheel speed) so the car feels like it
 * is driving even though the mesh never moves.
 */
export function createFloorMaterial(bg: string) {
  return new ShaderMaterial({
    uniforms: {
      uTravel: { value: 0 },
      uBg: { value: new Color(bg) },
      uFloor: { value: new Color("#1a1c20") },
      uLine: { value: new Color("#3a3e46") },
      uAccent: { value: new Color("#c8261c") },
      uXray: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vPos;
      void main() {
        vPos = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTravel;
      uniform float uXray;
      uniform vec3 uBg;
      uniform vec3 uFloor;
      uniform vec3 uLine;
      uniform vec3 uAccent;
      varying vec2 vPos;

      float gridLine(float coord, float width) {
        float d = abs(fract(coord - 0.5) - 0.5) / fwidth(coord);
        return 1.0 - min(d / width, 1.0);
      }

      void main() {
        float r = length(vPos);
        float fade = smoothstep(11.0, 2.5, r);
        // plane is rotated -90° on X, so local y maps to world -z (car's length axis)
        vec2 p = vPos * 0.5;
        p.y += uTravel;
        float g = max(gridLine(p.x, 1.0), gridLine(p.y, 1.0)) * 0.55;
        vec3 col = mix(uFloor, uLine, g * smoothstep(9.0, 1.5, r));
        // soft spotlight pool under the car
        col += uAccent * 0.05 * smoothstep(4.0, 0.0, r) * (1.0 - uXray);
        col += vec3(0.1, 0.45, 0.55) * 0.1 * smoothstep(5.0, 0.0, r) * uXray;
        gl_FragColor = vec4(mix(uBg, col, fade), 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
}

/**
 * WHEEL MOTION BLUR — a disc on the rim's outer face. Concentric rings of the
 * rim colour, smeared around the circle, fade in with wheel speed (uAmount) so
 * fast wheels read as a blur instead of strobing backwards.
 */
export function createWheelBlurMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uAmount: { value: 0 },
      uSpin: { value: 0 },
      uColor: { value: new Color("#ffffff") },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uAmount;
      uniform float uSpin;
      uniform vec3 uColor;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0;           // -1..1, radius 1 = 0.3 m
        float r = length(p);
        float a = atan(p.y, p.x);
        float rimR = 0.93;                     // rim edge (0.28 m / 0.3 m)
        float inside = smoothstep(rimR, rimR - 0.06, r);
        // spokes smeared into soft radial bands that drift with the spin
        float streak = 0.55 + 0.45 * sin(a * 5.0 + uSpin * 6.2831);
        float rings = 0.75 + 0.25 * sin(r * 38.0);
        float hub = smoothstep(0.22, 0.12, r);
        vec3 col = uColor * (0.35 + 0.5 * rings) * mix(0.85, 1.1, streak);
        col = mix(col, vec3(0.04), hub * 0.8);
        float alpha = inside * uAmount * mix(0.55, 0.85, streak * rings);
        gl_FragColor = vec4(col, alpha);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
  });
}

/**
 * WIND STREAKS — instanced thin ribbons that rush past the car. Every streak's
 * position is computed on the GPU from its seed and uTravel (distance driven,
 * accumulated in JS), so changing speed never makes them jump.
 */
export function createWindMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTravel: { value: 0 },
      uLength: { value: 1.5 },
      uOpacity: { value: 0 },
      uBoost: { value: 0 },
      uColor: { value: new Color("#cfefff") },
      uBoostColor: { value: new Color("#5fe3ff") },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;   // x, y, phase, speed multiplier
      uniform float uTravel;
      uniform float uLength;
      varying float vAlong;
      varying float vAcross;
      varying float vFade;
      void main() {
        float range = 26.0;
        float head = mod(aSeed.z + uTravel * aSeed.w, range) - range * 0.42; // flows toward +Z (car faces -Z)
        float len = uLength * (0.6 + aSeed.w * 0.5);
        vec3 p = vec3(aSeed.x, aSeed.y, head - position.z * len);
        p.xy += position.xy * 0.022;   // ribbon width (two crossed quads)
        vAlong = position.z;           // 0 = head, 1 = tail
        vAcross = (position.x + position.y) * 2.0; // -1..1 across the ribbon
        vFade = smoothstep(-11.0, -6.0, head) * smoothstep(15.0, 9.0, head);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      uniform float uBoost;
      uniform vec3 uColor;
      uniform vec3 uBoostColor;
      varying float vAlong;
      varying float vAcross;
      varying float vFade;
      void main() {
        float a = (1.0 - vAlong) * (1.0 - vAlong) * (1.0 - smoothstep(0.2, 1.0, abs(vAcross))) * vFade * uOpacity;
        gl_FragColor = vec4(mix(uColor, uBoostColor, uBoost), a);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
  });
}

/**
 * NITRO FLAME — an open cone pointing out of the tail. White-hot core → blue →
 * violet tips, flickering with value noise; uBoost scales intensity.
 */
export function createFlameMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uBoost: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform float uBoost;
      varying vec2 vUv;
      float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float noise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
      }
      void main() {
        float t = 1.0 - vUv.y;                      // 0 at the nozzle, 1 at the tip (cone apex = uv.y 1)
        float n = noise(vec2(vUv.x * 12.0, t * 6.0 - uTime * 18.0));
        float body = smoothstep(1.0, 0.15, t + n * 0.35);
        float diamonds = 0.75 + 0.25 * sin(t * 40.0 - uTime * 60.0);
        vec3 core = vec3(1.0, 0.97, 0.9);
        vec3 blue = vec3(0.25, 0.75, 1.0);
        vec3 violet = vec3(0.55, 0.25, 1.0);
        vec3 col = mix(core, blue, smoothstep(0.0, 0.35, t));
        col = mix(col, violet, smoothstep(0.45, 1.0, t));
        gl_FragColor = vec4(col * 2.0 * diamonds, body * uBoost);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
  });
}

/**
 * TIRE DUST — GPU particles kicked up behind the rear wheels. Each particle's
 * life is fract(seed + travel), so they loop forever without any CPU work.
 */
export function createDustMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTravel: { value: 0 },
      uOpacity: { value: 0 },
      uSize: { value: 60 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;   // side, phase, spread, rise
      uniform float uTravel;
      uniform float uSize;
      varying float vLife;
      void main() {
        float life = fract(aSeed.y + uTravel * (0.08 + aSeed.w * 0.05));
        vLife = life;
        vec3 p = position;                              // emitter: rear tyre contact patch
        p.x += aSeed.x * 0.83 + aSeed.z * life * 1.4;
        p.y += 0.05 + life * life * (0.5 + aSeed.w * 0.6);
        p.z += life * (3.5 + aSeed.w * 3.0);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_PointSize = uSize * (0.3 + life * 1.6) / -mv.z;
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      varying float vLife;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.0, d) * (1.0 - vLife) * smoothstep(0.0, 0.08, vLife) * uOpacity * 0.35;
        gl_FragColor = vec4(vec3(0.62, 0.64, 0.68), a);
      }
    `,
    transparent: true,
    depthWrite: false,
  });
}

/** Soft additive pool of light on the floor: a fake light that costs one quad. */
export function createGlowMaterial(color: string) {
  return new ShaderMaterial({
    uniforms: { uOpacity: { value: 0 }, uColor: { value: new Color(color) } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      uniform vec3 uColor;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0;
        float a = pow(max(1.0 - dot(p, p), 0.0), 2.0);
        gl_FragColor = vec4(uColor * a * uOpacity, 1.0);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
}
