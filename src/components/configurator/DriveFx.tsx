"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  ConeGeometry,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Points,
  RingGeometry,
} from "three";
import type { CarTargets } from "../three/Car";
import { createDustMaterial, createFlameMaterial, createGlowMaterial, createWindMaterial } from "../three/shaders";
import { driveSound, play } from "@/lib/audio";
import type { Tier } from "@/lib/device";

/**
 * Shared between the DOM (HUD buttons, keyboard) and the canvas, written every
 * frame — a ref, not React state, so driving never re-renders the page.
 */
export type DriveBus = {
  active: boolean;
  /** User input: steer -1 (left) … 1 (right), nitro held. */
  input: { steer: number; nitro: boolean };
  /** performance.now() of the last steer input; the car weaves on its own after a pause. */
  lastInput: number;
  /** Written by the scene, read by the HUD. */
  live: { kmh: number; boost: number; tank: number; steer: number };
  /**
   * Effect budget, 1 = everything. Drops (and never climbs back within a visit)
   * when frames run long, so a slow phone sheds wind streaks before it stutters.
   */
  quality: number;
};

export const newDriveBus = (): DriveBus => ({
  active: false,
  input: { steer: 0, nitro: false },
  lastInput: 0,
  live: { kmh: 0, boost: 0, tank: 1, steer: 0 },
  quality: 1,
});

/** Frame time above this (≈ 40 fps) for SLOW_FOR seconds sheds one effect level. */
const SLOW_FRAME = 1 / 40;
const SLOW_FOR = 1;

const CRUISE_SPIN = 3.4; // CarTargets.spin while cruising
const NITRO_SPIN = 6.8;
const KMH_PER_SPIN = 47; // display only: cruise ≈ 160 km/h, nitro ≈ 320 km/h

/** Car tail (faces -Z, so the rear is +Z): the GLB's triple centre exhaust. */
const TAIL_Z = 2.26;
const NOZZLES: [number, number, number][] = [
  [-0.105, 0.41, TAIL_Z],
  [0, 0.41, TAIL_Z],
  [0.105, 0.41, TAIL_Z],
];

export function DriveFx({
  bus,
  targets,
  tier,
  reducedMotion,
  driving,
}: {
  bus: RefObject<DriveBus>;
  targets: RefObject<CarTargets>;
  tier: Tier;
  reducedMotion: boolean;
  driving: boolean;
}) {
  // One "travel" odometer drives every looping effect, so they all agree on speed.
  const travel = useRef(0);
  // Effects (and their shaders) only load once someone actually drives: the
  // configurator itself pays nothing for them.
  const [armed, setArmed] = useState(false);
  if (driving && !armed) setArmed(true);
  return (
    <>
      <DriveController bus={bus} targets={targets} travel={travel} reducedMotion={reducedMotion} />
      {armed && !reducedMotion && (
        <>
          <Wind bus={bus} travel={travel} count={tier === "high" ? 220 : 120} />
          <Dust bus={bus} travel={travel} count={tier === "high" ? 160 : 80} />
          <Nitro bus={bus} />
        </>
      )}
    </>
  );
}

/** Input → steering / speed / nitro tank, sound, and camera feel. */
function DriveController({
  bus,
  targets,
  travel,
  reducedMotion,
}: {
  bus: RefObject<DriveBus>;
  targets: RefObject<CarTargets>;
  travel: RefObject<number>;
  reducedMotion: boolean;
}) {
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const invalidate = useThree((s) => s.invalidate);
  const st = useRef({ t: 0, wasOn: false, wasNitro: false, shaking: false, onFor: 0, slowFor: 0, frame: 1 / 60 });

  useEffect(
    () => () => {
      driveSound(null);
      camera.clearViewOffset();
      camera.zoom = 1;
      camera.updateProjectionMatrix();
    },
    [camera],
  );

  useFrame((state, dt) => {
    const b = bus.current;
    const s = st.current;
    const d = Math.min(dt, 1 / 20);
    const on = b.active;
    const L = b.live;
    s.t += d;

    // Adaptive quality: watch real frame time while driving (ignoring the first
    // second, when effect shaders compile, and tab-switch gaps).
    s.onFor = on ? s.onFor + d : 0;
    if (on && s.onFor > 1 && dt < 0.25) {
      s.frame += (dt - s.frame) * 0.1;
      s.slowFor = s.frame > SLOW_FRAME ? s.slowFor + dt : 0;
      if (s.slowFor > SLOW_FOR && b.quality > 0.25) {
        b.quality = b.quality > 0.5 ? 0.5 : 0.25;
        s.slowFor = 0;
        s.frame = 1 / 60;
      }
    }

    // Nitro: drains while held, refills slowly; needs a little in the tank to fire.
    const nitro = on && b.input.nitro && (L.tank > 0.02 || (s.wasNitro && L.tank > 0));
    L.tank = MathUtils.clamp(L.tank + (nitro ? -0.3 : 0.12) * d, 0, 1);
    L.boost = MathUtils.damp(L.boost, nitro ? 1 : 0, nitro ? 6 : 2.5, d);
    if (L.boost < 0.001) L.boost = 0;
    if (nitro && !s.wasNitro) play("wind");
    s.wasNitro = nitro;

    // Steering: the visitor's input, or a lazy weave when they let go.
    const idle = performance.now() - b.lastInput > 1600;
    const weave = Math.sin(s.t * 0.8) * 0.5 + Math.sin(s.t * 0.37 + 1.3) * 0.3;
    const steerT = !on ? 0 : b.input.steer !== 0 ? b.input.steer : idle ? weave : 0;
    L.steer = MathUtils.damp(L.steer, steerT, 6, d);
    if (Math.abs(L.steer) < 0.0005 && steerT === 0) L.steer = 0;

    const spin = on ? CRUISE_SPIN + (NITRO_SPIN - CRUISE_SPIN) * L.boost : 0;
    targets.current.spin = spin;
    targets.current.steer = steerT;
    targets.current.boost = L.boost;
    L.kmh = MathUtils.damp(L.kmh, spin * KMH_PER_SPIN, on ? 1.4 : 2, d);
    if (L.kmh < 0.5 && !on) L.kmh = 0;
    travel.current += (L.kmh / 3.6) * d * 0.55; // scaled so streaks read as fast, not as a blur

    // EV whine + wind noise (silent unless the visitor has turned sound on)
    if (on) driveSound(L.kmh / 3.6 / 1.6, 0.35 + L.boost * 0.65);
    else if (s.wasOn) driveSound(null);
    s.wasOn = on;

    // Camera feel: a wider lens on nitro (zoom < 1) and a road-rumble shake.
    // Shake goes through setViewOffset so it never fights OrbitControls.
    const zoom = reducedMotion ? 1 : 1 / (1 + L.boost * 0.14);
    const amp = reducedMotion ? 0 : ((L.kmh / 320) * 1.2 + L.boost * 3.5) * b.quality; // px
    if (amp > 0.05) {
      const { width, height } = state.size;
      const t = s.t;
      const sx = (Math.sin(t * 37) + Math.sin(t * 59 + 1.7) * 0.6) * amp;
      const sy = (Math.sin(t * 43 + 0.5) + Math.sin(t * 71 + 2.3) * 0.6) * amp * 0.7;
      camera.setViewOffset(width, height, sx, sy, width, height);
      s.shaking = true;
    } else if (s.shaking) {
      camera.clearViewOffset();
      s.shaking = false;
    }
    if (camera.zoom !== zoom || s.shaking) {
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
    }

    if (on || L.kmh > 0 || L.boost > 0 || L.steer !== 0) invalidate();
  });
  return null;
}

/** Ribbons of air rushing past, kept out of the car's body. */
function Wind({ bus, travel, count }: { bus: RefObject<DriveBus>; travel: RefObject<number>; count: number }) {
  const { geo, mat } = useMemo(() => {
    // Two crossed quads along +Z (0 = head … 1 = tail), so a ribbon is visible from any angle.
    // prettier-ignore
    const pos = new Float32Array([
      -0.5, 0, 0,  0.5, 0, 0,  -0.5, 0, 1,  0.5, 0, 1,
      0, -0.5, 0,  0, 0.5, 0,  0, -0.5, 1,  0, 0.5, 1,
    ]);
    const geo = new InstancedBufferGeometry();
    geo.setAttribute("position", new BufferAttribute(pos, 3));
    geo.setIndex([0, 2, 1, 1, 2, 3, 4, 6, 5, 5, 6, 7]);
    const seeds = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      let x = 0;
      let y = 0;
      // Rejection-sample around the car's cross-section (≈ 2 m wide, 1.25 m tall).
      do {
        x = (Math.random() * 2 - 1) * 4.2;
        y = 0.04 + Math.pow(Math.random(), 1.6) * 3;
      } while (Math.abs(x) < 1.15 && y < 1.45);
      seeds.set([x, y, Math.random() * 26, 0.7 + Math.random() * 0.9], i * 4);
    }
    geo.setAttribute("aSeed", new InstancedBufferAttribute(seeds, 4));
    geo.instanceCount = count;
    return { geo, mat: createWindMaterial() };
  }, [count]);
  useEffect(() => () => (geo.dispose(), mat.dispose()), [geo, mat]);

  const mesh = useRef<Mesh>(null);
  useFrame((_, dt) => {
    const L = bus.current.live;
    const u = mat.uniforms;
    u.uTravel.value = travel.current;
    u.uOpacity.value = MathUtils.damp(u.uOpacity.value, MathUtils.clamp((L.kmh - 40) / 140, 0, 1) * (0.55 + L.boost * 0.6), 4, Math.min(dt, 0.05));
    u.uLength.value = 1.2 + L.boost * 3.4;
    u.uBoost.value = L.boost;
    geo.instanceCount = Math.max(1, Math.round(count * bus.current.quality));
    if (mesh.current) mesh.current.visible = u.uOpacity.value > 0.003;
  });
  return <mesh ref={mesh} geometry={geo} material={mat} frustumCulled={false} renderOrder={4} />;
}

/** Spray off the rear tyres. */
function Dust({ bus, travel, count }: { bus: RefObject<DriveBus>; travel: RefObject<number>; count: number }) {
  const { geo, mat } = useMemo(() => {
    const geo = new BufferGeometry();
    const pos = new Float32Array(count * 3);
    const seeds = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      pos.set([0, 0, 1.6], i * 3); // rear axle ≈ z 1.5
      seeds.set([i % 2 ? 1 : -1, Math.random(), (Math.random() * 2 - 1) * 0.5, Math.random()], i * 4);
    }
    geo.setAttribute("position", new BufferAttribute(pos, 3));
    geo.setAttribute("aSeed", new BufferAttribute(seeds, 4));
    return { geo, mat: createDustMaterial() };
  }, [count]);
  useEffect(() => () => (geo.dispose(), mat.dispose()), [geo, mat]);
  const dpr = useThree((s) => s.viewport.dpr);
  const pts = useRef<Points>(null);
  useFrame((_, dt) => {
    const L = bus.current.live;
    const u = mat.uniforms;
    u.uTravel.value = travel.current;
    u.uSize.value = 70 * dpr;
    u.uOpacity.value = MathUtils.damp(u.uOpacity.value, MathUtils.clamp(L.kmh / 200, 0, 1) * (0.6 + L.boost), 3, Math.min(dt, 0.05));
    if (pts.current) pts.current.visible = u.uOpacity.value > 0.003 && bus.current.quality > 0.5;
  });
  return <points ref={pts} geometry={geo} material={mat} frustumCulled={false} renderOrder={4} />;
}

/**
 * Exhaust flames, a blue glow on the floor, and a shockwave ring when nitro fires.
 * The glow is a painted additive decal, not a real light: a light would make
 * every PBR material on the car pay for it per pixel, every frame.
 */
function Nitro({ bus }: { bus: RefObject<DriveBus> }) {
  const { cone, flame, ring, ringMat, pool, poolMat } = useMemo(() => {
    const cone = new ConeGeometry(0.042, 1, 20, 1, true);
    cone.rotateX(Math.PI / 2); // apex toward +Z (behind the car)
    cone.translate(0, 0, 0.5); // base at the nozzle
    const ring = new RingGeometry(0.55, 0.62, 64);
    const ringMat = new MeshBasicMaterial({ color: "#5fe3ff", transparent: true, opacity: 0, blending: AdditiveBlending, depthWrite: false });
    const pool = new PlaneGeometry(2.4, 3.2);
    pool.rotateX(-Math.PI / 2);
    return { cone, flame: createFlameMaterial(), ring, ringMat, pool, poolMat: createGlowMaterial("#4fc8ff") };
  }, []);
  useEffect(
    () => () => [cone, flame, ring, ringMat, pool, poolMat].forEach((x) => x.dispose()),
    [cone, flame, ring, ringMat, pool, poolMat],
  );

  const flames = useRef<(Mesh | null)[]>([]);
  const wave = useRef<Mesh>(null);
  const glow = useRef<Mesh>(null);
  const st = useRef({ fired: -10, was: false });

  useFrame((state) => {
    const L = bus.current.live;
    const t = state.clock.elapsedTime;
    flame.uniforms.uTime.value = t;
    flame.uniforms.uBoost.value = L.boost;
    flames.current.forEach((m, i) => {
      if (!m) return;
      m.visible = L.boost > 0.01;
      const flicker = 0.85 + Math.sin(t * 47 + i * 2) * 0.1 + Math.sin(t * 83 + i) * 0.05;
      m.scale.set(0.8 + L.boost * 0.6, 0.8 + L.boost * 0.6, (0.3 + L.boost * 1.4) * flicker);
    });
    poolMat.uniforms.uOpacity.value = L.boost * 0.55 * (0.9 + Math.sin(t * 61) * 0.1);
    if (glow.current) glow.current.visible = L.boost > 0.01;

    // Shockwave on the rising edge of nitro
    const firing = L.boost > 0.25;
    if (firing && !st.current.was) st.current.fired = t;
    st.current.was = firing;
    const age = t - st.current.fired;
    if (wave.current) {
      const live = age < 0.7;
      wave.current.visible = live;
      if (live) {
        wave.current.scale.setScalar(1 + age * 7);
        wave.current.position.z = TAIL_Z + 0.2 + age * 3;
        ringMat.opacity = (1 - age / 0.7) ** 2 * 0.9;
      }
    }
  });

  return (
    <group>
      {NOZZLES.map((p, i) => (
        <mesh
          key={i}
          ref={(m) => {
            flames.current[i] = m;
          }}
          position={p}
          geometry={cone}
          material={flame}
          visible={false}
          renderOrder={5}
          frustumCulled={false}
        />
      ))}
      <mesh ref={wave} geometry={ring} material={ringMat} position={[0, 0.45, TAIL_Z]} visible={false} renderOrder={5} />
      <mesh ref={glow} geometry={pool} material={poolMat} position={[0, 0.006, TAIL_Z + 1.1]} visible={false} renderOrder={3} />
    </group>
  );
}
