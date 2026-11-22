"use client";

import { useEffect, useRef, type PointerEvent, type RefObject } from "react";
import type { Dictionary } from "@/i18n/dictionaries/en";
import type { DriveBus } from "./DriveFx";
import styles from "./Configurator.module.scss";

type Steer = -1 | 0 | 1;

/**
 * Drive-mode overlay: speedometer, nitro gauge, hold-to-steer / hold-for-nitro
 * buttons (touch + mouse) and keyboard (← → / A D steer, Space / Shift nitro).
 * Numbers are written straight to the DOM from a rAF loop: no React re-renders
 * at 60 fps.
 */
export function DriveHud({ bus, t, onExit }: { bus: RefObject<DriveBus>; t: Dictionary["configurator"]; onExit: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const speed = useRef<HTMLSpanElement>(null);
  const held = useRef({ left: false, right: false, keys: new Set<string>() });

  // Speed, nitro tank and boost glow. Values are quantised and written only when
  // they change, so a steady cruise costs no style recalcs at all.
  useEffect(() => {
    let raf = 0;
    const last = { kmh: -1, tank: "", boost: "", on: "", empty: "" };
    const tick = () => {
      const L = bus.current.live;
      const el = root.current;
      const kmh = Math.round(L.kmh);
      if (speed.current && kmh !== last.kmh) speed.current.textContent = String((last.kmh = kmh));
      if (el) {
        const tank = L.tank.toFixed(2);
        const boost = L.boost.toFixed(2);
        const on = L.boost > 0.05 ? "true" : "false";
        const empty = L.tank < 0.03 ? "true" : "false";
        if (tank !== last.tank) el.style.setProperty("--tank", (last.tank = tank));
        if (boost !== last.boost) el.style.setProperty("--boost", (last.boost = boost));
        if (on !== last.on) el.dataset.boost = last.on = on;
        if (empty !== last.empty) el.dataset.empty = last.empty = empty;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [bus]);

  // Keyboard
  useEffect(() => {
    const keys = held.current.keys;
    const sync = () => {
      const b = bus.current;
      const left = keys.has("left") || held.current.left;
      const right = keys.has("right") || held.current.right;
      b.input.steer = ((right ? 1 : 0) - (left ? 1 : 0)) as Steer;
      if (b.input.steer !== 0) b.lastInput = performance.now();
      b.input.nitro = keys.has("nitro") || keys.has("nitroBtn");
    };
    const map = (e: KeyboardEvent) =>
      ({ ArrowLeft: "left", a: "left", A: "left", ArrowRight: "right", d: "right", D: "right", " ": "nitro", Shift: "nitro", ArrowUp: "nitro", w: "nitro", W: "nitro" })[e.key];
    const down = (e: KeyboardEvent) => {
      const k = map(e);
      if (!k) return;
      // Leave Space / arrows alone on real controls (buttons, inputs) — except our own HUD buttons.
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("input, select, textarea, a") || (el?.closest("button") && !root.current?.contains(el))) return;
      e.preventDefault();
      keys.add(k);
      sync();
    };
    const up = (e: KeyboardEvent) => {
      const k = map(e);
      if (!k) return;
      keys.delete(k);
      sync();
    };
    const blur = () => {
      keys.clear();
      held.current.left = held.current.right = false;
      sync();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
      blur();
    };
  }, [bus]);

  /** Press-and-hold for pointer (mouse / touch / pen). */
  const hold = (which: "left" | "right" | "nitro") => {
    const set = (on: boolean) => {
      const b = bus.current;
      if (which === "nitro") {
        if (on) held.current.keys.add("nitroBtn");
        else held.current.keys.delete("nitroBtn");
        b.input.nitro = on || held.current.keys.has("nitro");
        return;
      }
      held.current[which] = on;
      const left = held.current.left || held.current.keys.has("left");
      const right = held.current.right || held.current.keys.has("right");
      b.input.steer = (right ? 1 : 0) - (left ? 1 : 0);
      b.lastInput = performance.now();
    };
    return {
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        set(true);
      },
      onPointerUp: () => set(false),
      onPointerCancel: () => set(false),
      onLostPointerCapture: () => set(false),
      onContextMenu: (e: React.MouseEvent) => e.preventDefault(), // long-press menu on mobile
    };
  };

  return (
    <div ref={root} className={styles.hud} role="group" aria-label={t.driveControls}>
      <div className={styles.speedlines} aria-hidden="true" />

      <div className={styles.gauge} aria-hidden="true">
        <div className={styles.dial}>
          <span ref={speed} className={styles.kmh}>
            0
          </span>
          <span className={styles.unit}>{t.speedUnit}</span>
        </div>
        <div className={styles.tank}>
          <span className={styles.tankLabel}>{t.nitro}</span>
          <span className={styles.tankBar}>
            <i />
          </span>
        </div>
      </div>

      <button type="button" className={`${styles.chip} ${styles.exit}`} onClick={onExit}>
        {t.driveExit} <span aria-hidden="true">×</span>
      </button>

      <div className={styles.pad}>
        <button type="button" className={styles.padBtn} aria-label={t.steerLeft} {...hold("left")}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 5 8 12l7 7" />
          </svg>
        </button>
        <button type="button" className={`${styles.padBtn} ${styles.nitroBtn}`} {...hold("nitro")}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M13 2 5 14h6l-1 8 8-12h-6z" />
          </svg>
          {t.nitro}
        </button>
        <button type="button" className={styles.padBtn} aria-label={t.steerRight} {...hold("right")}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m9 5 7 7-7 7" />
          </svg>
        </button>
      </div>

      <p className={styles.driveHint}>
        <span className={styles.keysHint}>{t.driveHint}</span>
        <span className={styles.touchHint}>{t.driveTouchHint}</span>
      </p>
      <p className="sr-only" role="status">
        {t.driveOn}
      </p>
    </div>
  );
}
