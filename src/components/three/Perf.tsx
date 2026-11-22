"use client";

import { useEffect, useRef } from "react";
import { perfState } from "@/lib/store";
import { useFrame, useThree } from "@react-three/fiber";
import type { Camera, Object3D, WebGLRenderer } from "three";

/** Lives inside <Canvas>: samples renderer stats without React re-renders. */
export function PerfProbe() {
  const gl = useThree((s) => s.gl);
  const acc = useRef({ t: 0, n: 0 });
  useGpuTimer(gl);
  useFrame((_, dt) => {
    acc.current.t += dt;
    acc.current.n += 1;
    perfState.frames += 1;
    perfState.calls = gl.info.render.calls;
    perfState.triangles = gl.info.render.triangles;
    perfState.geometries = gl.info.memory.geometries;
    perfState.textures = gl.info.memory.textures;
    perfState.dpr = gl.getPixelRatio();
    if (acc.current.t > 0.5) {
      perfState.fps = Math.round(acc.current.n / acc.current.t);
      acc.current = { t: 0, n: 0 };
    }
  });
  return null;
}

/**
 * GPU time per frame (?perf only): wraps renderer.render in a WebGL2 timer
 * query. FPS says "60" on any fast machine; GPU ms says how much headroom is
 * left for a phone with a tenth of the GPU.
 */
function useGpuTimer(gl: WebGLRenderer) {
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has("perf")) return;
    (window as unknown as { __kazeGl?: WebGLRenderer }).__kazeGl = gl; // console access while profiling
    const ctx = gl.getContext();
    if (!(ctx instanceof WebGL2RenderingContext)) return;
    const ext = ctx.getExtension("EXT_disjoint_timer_query_webgl2");
    if (!ext) return;
    const orig = gl.render;
    const pending: WebGLQuery[] = [];
    const samples: number[] = [];
    // Collect finished queries on our own rAF: with frameloop="demand" the
    // renderer can sit idle for seconds, so polling inside render() would stall.
    let raf = 0;
    const poll = () => {
      while (pending.length && ctx.getQueryParameter(pending[0], ctx.QUERY_RESULT_AVAILABLE)) {
        const q = pending.shift()!;
        if (!ctx.getParameter(ext.GPU_DISJOINT_EXT)) {
          samples.push(Number(ctx.getQueryParameter(q, ctx.QUERY_RESULT)) / 1e6);
          if (samples.length > 30) samples.shift();
          perfState.gpuMs = samples.reduce((a, b) => a + b, 0) / samples.length;
        }
        ctx.deleteQuery(q);
      }
      raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    gl.render = function (this: WebGLRenderer, scene: Object3D, camera: Camera) {
      if (pending.length > 4) return orig.call(this, scene, camera); // never queue up
      const q = ctx.createQuery()!;
      ctx.beginQuery(ext.TIME_ELAPSED_EXT, q);
      orig.call(this, scene, camera);
      ctx.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push(q);
    };
    return () => {
      cancelAnimationFrame(raf);
      gl.render = orig;
      pending.forEach((q) => ctx.deleteQuery(q));
      perfState.gpuMs = -1;
    };
  }, [gl]);
}
