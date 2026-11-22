"use client";

import { Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { useGLTF, useTexture } from "@react-three/drei";
import {
  CircleGeometry,
  Color,
  Material,
  MathUtils,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MultiplyBlending,
  Object3D,
  Quaternion,
  Vector3,
} from "three";
import { RIMS, type RimFinish } from "@/content/car";
import { createWheelBlurMaterial, createXrayMaterial } from "./shaders";
import { Engine } from "./Engine";
import { installLoadingBridge } from "./loadingBridge";

installLoadingBridge(); // before useGLTF.preload (bottom of file) starts fetching

export const CAR_URL = "/models/car.v1.glb"; // versioned: cached immutable (next.config.ts)
/** Draco decoder is self-hosted (public/draco) — no third-party CDN at runtime. */
export const DRACO_PATH = "/draco/r187/"; // decoder copied from three r187

/** "Targets" are written by UI / scroll; the car eases toward them every frame. */
export type CarTargets = {
  paint: string;
  rim: RimFinish["id"];
  leather: string;
  xray: number; // 0 = solid, 1 = full x-ray
  spin: number; // wheel speed: 1 ≈ show-room roll, negative = reversing
  /** Front-wheel steer: -1 (full left) … 1 (full right). Optional: parked = 0. */
  steer?: number;
  /** Nitro load 0..1: squats the tail, lifts the nose. */
  boost?: number;
};

/** Live (damped) values other components can read, e.g. the engine reveal. */
export type CarLive = { xray: number; steer: number; boost: number };

const WHEELS = ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"];
const FRONT = ["wheel_fl", "wheel_fr"];
/** Max front-wheel yaw (rad) and steering-wheel turn (rad) at steer = ±1. */
const WHEEL_LOCK = 0.42;
const HANDWHEEL_LOCK = 2.1;
/** Above this angular speed (rad/s) the spokes would strobe (wagon-wheel effect):
 *  the visible spin is capped and a motion-blur disc takes over. */
const MAX_VISIBLE_SPIN = 30;
const BLUR_DISC = new CircleGeometry(0.3, 48);
const Y = new Vector3(0, 1, 0);
const X = new Vector3(1, 0, 0);
const Z = new Vector3(0, 0, 1);

export function Car({
  targets,
  reducedMotion = false,
  onReady,
  shadow = true,
  engine = true,
  lean = true,
}: {
  targets: RefObject<CarTargets>;
  reducedMotion?: boolean;
  onReady?: () => void;
  /** Baked contact shadow (multiply blend — needs an opaque canvas). */
  shadow?: boolean;
  /** Lazy-load the x-ray engine model. */
  engine?: boolean;
  /** Body roll / squat from steer + boost (off where the parent already tilts the car). */
  lean?: boolean;
}) {
  const { scene } = useGLTF(CAR_URL, DRACO_PATH);
  const invalidate = useThree((s) => s.invalidate);
  const live = useRef<CarLive>({ xray: 0, steer: 0, boost: 0 });

  const rig = useMemo(() => {
    // Clone so the cached GLTF stays pristine (both routes share the cache).
    // Object3D.clone() shares geometry → no extra GPU memory.
    const solid = scene.clone(true);

    const paint = new MeshPhysicalMaterial({
      color: targets.current.paint,
      metalness: 0.55,
      roughness: 0.32,
      clearcoat: 1,
      clearcoatRoughness: 0.03,
    });
    const rim = new MeshStandardMaterial({ color: "#ffffff", metalness: 1, roughness: 0.12 });
    const leather = new MeshStandardMaterial({ color: targets.current.leather, metalness: 0, roughness: 0.62 });
    // Opacity glass instead of `transmission`: transmission renders the scene a
    // second time into a texture — too expensive on phones.
    const glass = new MeshPhysicalMaterial({
      color: "#ffffff",
      metalness: 0.2,
      roughness: 0,
      transparent: true,
      opacity: 0.22,
      envMapIntensity: 1.5,
    });
    const badge = new MeshStandardMaterial({ color: "#1b1c1f", metalness: 1, roughness: 0.25 });
    // The GLB ships arch liners, diffuser and sills in flat light grey: next to
    // a silver paint they read as unpainted body panels. Real cars: satin black.
    const satin = new MeshPhysicalMaterial({ color: "#16171a", metalness: 0.2, roughness: 0.55, clearcoat: 0.3 });

    // Tail-light lenses + reflectors: tinted glass that follows the paint (colour-matched lights).
    const lens = new MeshPhysicalMaterial({ roughness: 0.05, clearcoat: 1, transparent: true, opacity: 0.88, emissiveIntensity: 0.35 });

    const owned = new Set<Material>([paint, rim, leather, glass, badge, satin, lens]);
    const cloned = new Map<Material, Material>();

    solid.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      // three renames duplicate names on load (centre, centre_1, centre_2…) — strip the suffix
      const n = o.name.replace(/_\d+$/, "");
      if (n === "body") o.material = paint;
      else if (n === "brakes" || n === "lights_red") o.material = lens;
      else if (/^(interior_(dark|light)|carpet|carbon_fibre(_trim)?|steering_carbon)$/.test(n)) o.material = satin;
      else if (n.startsWith("rim_")) o.material = rim;
      else if (n === "leather" || n === "steering_leather") o.material = leather;
      else if (n === "glass") o.material = glass;
      else if (n === "yellow_trim" || n === "centre" || n === "steering_centre") o.material = badge;
      else {
        const src = o.material as Material;
        if (!cloned.has(src)) cloned.set(src, src.clone());
        o.material = cloned.get(src)!;
      }
    });
    cloned.forEach((m) => owned.add(m));
    owned.forEach((m) => (m.userData.baseOpacity = m.transparent ? m.opacity : 1));
    owned.forEach((m) => (m.userData.baseTransparent = m.transparent));

    // X-ray "ghost": same geometry, one shared shader material.
    const xray = createXrayMaterial();
    const ghost = solid.clone(true);
    ghost.traverse((o) => {
      if (o instanceof Mesh) o.material = xray;
    });
    ghost.visible = false;

    const wheels = [...WHEELS.map((w) => solid.getObjectByName(w)), ...WHEELS.map((w) => ghost.getObjectByName(w))].filter(
      Boolean,
    ) as Object3D[];

    // Motion-blur discs on the outer face of each rim (solid car only): they fade in
    // once the wheel spins faster than the eye (or a 60 Hz screen) can follow.
    const blur = createWheelBlurMaterial();
    owned.add(blur);
    blur.userData.skipFade = true;
    WHEELS.forEach((name) => {
      const w = solid.getObjectByName(name);
      if (!w) return;
      const side = w.position.x > 0 ? 1 : -1; // wheel axle = local X, outer face points away from the car
      const disc = new Mesh(BLUR_DISC, blur);
      disc.position.x = side * 0.15;
      disc.rotation.y = (side * Math.PI) / 2;
      disc.renderOrder = 3;
      w.add(disc);
    });

    // Steering: the GLB's front wheels spin about their own axle, so yawing them
    // directly would wobble. Re-parent each into a pivot that only yaws.
    const steerPivots: Object3D[] = [];
    for (const root of [solid, ghost]) {
      FRONT.forEach((name) => {
        const w = root.getObjectByName(name);
        if (!w?.parent) return;
        const pivot = new Object3D();
        pivot.name = `${name}_steer`;
        pivot.position.copy(w.position);
        w.parent.add(pivot);
        pivot.add(w);
        w.position.set(0, 0, 0);
        steerPivots.push(pivot);
      });
    }

    // Steering wheel turns about its column; the column axis = the rim's local Y.
    const handwheels = [solid, ghost]
      .map((root) => root.getObjectByName("steering_wheel"))
      .filter(Boolean)
      .map((node) => {
        const rimQ = node!.getObjectByName("steering_leather")?.quaternion ?? new Quaternion();
        return { node: node!, base: node!.quaternion.clone(), axis: Y.clone().applyQuaternion(rimQ).normalize() };
      });

    // Body (everything but wheels + steering wheel) rolls in corners, squats on nitro.
    const bodies = [solid, ghost]
      .map((root) => root.getObjectByName("main"))
      .filter(Boolean)
      .map((node) => ({ node: node!, base: node!.quaternion.clone() }));

    return { solid, ghost, wheels, steerPivots, handwheels, bodies, blur, paint, lens, rim, leather, xray, owned };
  }, [scene]); // eslint-disable-line react-hooks/exhaustive-deps

  // Manual disposal: R3F only auto-disposes objects it created declaratively.
  useEffect(() => {
    onReady?.();
    invalidate(); // demand mode: draw the first frame once the model has arrived
    return () => rig.owned.forEach((m) => m.dispose());
  }, [rig]); // eslint-disable-line react-hooks/exhaustive-deps

  const tmp = useMemo(() => ({ paint: new Color(), leather: new Color(), rim: new Color(), q: new Quaternion(), q2: new Quaternion() }), []);
  const spinSpeed = useRef(0);
  const wasTransparent = useRef(false);

  useFrame((state, dt) => {
    const t = targets.current;
    const d = Math.min(dt, 1 / 20); // avoid jumps after a tab switch
    let animating = false;

    // Colours ease toward their target (smooth swatch transitions)
    const k = 1 - Math.exp(-6 * d);
    for (const [mat, hex, c] of [
      [rig.paint, t.paint, tmp.paint],
      [rig.leather, t.leather, tmp.leather],
    ] as const) {
      c.set(hex);
      mat.color.lerp(c, k);
      if (Math.abs(mat.color.r - c.r) + Math.abs(mat.color.g - c.g) + Math.abs(mat.color.b - c.b) > 0.002) animating = true;
    }
    rig.lens.color.copy(rig.paint.color); // lenses ride on the paint's eased colour
    rig.lens.emissive.copy(rig.paint.color);
    const rimDef = RIMS.find((r) => r.id === t.rim) ?? RIMS[0];
    tmp.rim.set(rimDef.hex);
    rig.rim.color.lerp(tmp.rim, k);
    rig.rim.roughness = MathUtils.lerp(rig.rim.roughness, rimDef.roughness, k);
    if (Math.abs(rig.rim.color.r - tmp.rim.r) > 0.002) animating = true;

    // X-ray cross-fade: solid fades out while the ghost fades in.
    const x = MathUtils.damp(live.current.xray, t.xray, 4, d);
    live.current.xray = Math.abs(x - t.xray) < 0.001 ? t.xray : x;
    const xv = live.current.xray;
    if (xv !== t.xray) animating = true;

    rig.ghost.visible = xv > 0.002;
    rig.solid.visible = xv < 0.998;
    const fading = xv > 0.002;
    if (fading !== wasTransparent.current) {
      // Toggling `transparent` switches shader programs, so only do it on change.
      rig.owned.forEach((m) => {
        if (m.userData.skipFade) return;
        m.transparent = fading || m.userData.baseTransparent;
        m.depthWrite = !fading || !m.userData.baseTransparent;
        m.needsUpdate = true;
      });
      wasTransparent.current = fading;
    }
    if (fading) rig.owned.forEach((m) => !m.userData.skipFade && (m.opacity = m.userData.baseOpacity * (1 - xv)));
    rig.xray.uniforms.uOpacity.value = xv;
    if (xv > 0.002) {
      rig.xray.uniforms.uTime.value = state.clock.elapsedTime;
      rig.xray.uniforms.uSweep.value = reducedMotion ? 99 : ((state.clock.elapsedTime * 0.45) % 1) * 6 - 3;
      animating = true;
    }

    // Wheels
    spinSpeed.current = MathUtils.damp(spinSpeed.current, reducedMotion ? 0 : t.spin, 2, d);
    if (Math.abs(spinSpeed.current) > 0.001) {
      const w = spinSpeed.current * 14; // rad/s
      const visible = Math.sign(w) * Math.min(Math.abs(w), MAX_VISIBLE_SPIN);
      rig.wheels.forEach((wheel) => wheel.rotateX(visible * d));
      animating = true;
    }
    const blurAmt = MathUtils.clamp((Math.abs(spinSpeed.current * 14) - MAX_VISIBLE_SPIN * 0.6) / 30, 0, 1) * (1 - xv);
    rig.blur.uniforms.uAmount.value = blurAmt;
    rig.blur.uniforms.uColor.value.copy(rig.rim.color);
    rig.blur.uniforms.uSpin.value = (rig.blur.uniforms.uSpin.value + spinSpeed.current * d * 3) % 1000;
    rig.blur.visible = blurAmt > 0.002;

    // Steering, body roll and nitro squat (all eased, so key taps feel analogue)
    const steerT = reducedMotion ? 0 : (t.steer ?? 0);
    const boostT = reducedMotion ? 0 : (t.boost ?? 0);
    const st = (live.current.steer = MathUtils.damp(live.current.steer, steerT, 7, d));
    const bo = (live.current.boost = MathUtils.damp(live.current.boost, boostT, 4, d));
    if (Math.abs(st - steerT) > 0.0005 || Math.abs(bo - boostT) > 0.0005 || st !== 0 || bo !== 0) {
      if (Math.abs(st - steerT) < 0.0005) live.current.steer = steerT;
      if (Math.abs(bo - boostT) < 0.0005) live.current.boost = boostT;
      rig.steerPivots.forEach((p) => (p.rotation.y = -live.current.steer * WHEEL_LOCK)); // car faces -Z: +Y yaw = left
      rig.handwheels.forEach(({ node, base, axis }) => node.quaternion.copy(base).multiply(tmp.q.setFromAxisAngle(axis, live.current.steer * HANDWHEEL_LOCK)));
      if (lean) {
        const roll = live.current.steer * 0.035 * Math.min(Math.abs(spinSpeed.current) / 3, 1);
        tmp.q.setFromAxisAngle(Z, roll).multiply(tmp.q2.setFromAxisAngle(X, live.current.boost * 0.022));
        rig.bodies.forEach(({ node, base }) => node.quaternion.copy(tmp.q).multiply(base));
      }
      if (live.current.steer !== steerT || live.current.boost !== boostT) animating = true;
    }

    // Render-on-demand: keep asking for frames only while something moves.
    if (animating) invalidate();
  });

  return (
    <group>
      <primitive object={rig.solid} />
      <primitive object={rig.ghost} />
      {shadow && <BakedShadow />}
      {engine && <DeferredEngine live={live} reducedMotion={reducedMotion} />}
    </group>
  );
}

/** Pre-baked ambient-occlusion texture: zero runtime shadow cost. */
function BakedShadow() {
  const map = useTexture("/models/car_ao.v1.png");
  return (
    <mesh rotation-x={-Math.PI / 2} position-y={0.002} renderOrder={2}>
      <planeGeometry args={[0.655 * 4, 1.3 * 4]} />
      <meshBasicMaterial map={map} blending={MultiplyBlending} toneMapped={false} transparent premultipliedAlpha />
    </mesh>
  );
}

/**
 * Progressive loading: the engine GLB is only requested once the car is on
 * screen and the main thread is idle, so it never competes with the hero.
 */
function DeferredEngine({ live, reducedMotion }: { live: RefObject<CarLive>; reducedMotion: boolean }) {
  const [mount, setMount] = useState(false);
  useEffect(() => {
    // `timeout` guarantees it still loads on a busy main thread / background tab
    const ric = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 600));
    const id = ric(() => setMount(true), { timeout: 2500 });
    return () => (window.cancelIdleCallback ?? window.clearTimeout)(id as number);
  }, []);
  if (!mount) return null;
  return (
    <Suspense fallback={null}>
      <Engine live={live} reducedMotion={reducedMotion} />
    </Suspense>
  );
}

useGLTF.preload(CAR_URL, DRACO_PATH);
