"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SnapCompute } from "@farcaster/snap/react";

/**
 * Drives a continuous Snap Compute session in the browser (FIP §6.3).
 *
 * The harness in `@farcaster/snap-compute` owns the fixed-timestep loop,
 * checkpoint construction, and session lifecycle. This hook supplies the parts
 * that are genuinely platform-specific: the animation frame that paces it, the
 * page visibility events that background it, and the local stores standing in
 * for protocol state.
 */

export type ContinuousStatus = "idle" | "running" | "suspended" | "ended";

export interface CheckpointSummary {
  tickStart: number;
  tickEnd: number;
  stateWrites: number;
  messages: number;
  inputEvents: number;
  finalSessionRoot: string;
  reason?: string;
}

export interface ContinuousSession {
  status: ContinuousStatus;
  tick: number;
  /** Retained scene as a json-render spec, or null before `init` runs. */
  sceneSpec: { root: string | null; elements: Record<string, unknown> } | null;
  checkpoints: CheckpointSummary[];
  error: string | null;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  pressButton: (name: string) => void;
  setButton: (name: string, pressed: boolean) => void;
  moveAxis: (name: string, value: number) => void;
}

export function useContinuousSession(
  compute: SnapCompute | null,
  fid: number,
  snapUrl: string | null,
  localStore: Record<string, unknown>,
): ContinuousSession {
  const [status, setStatus] = useState<ContinuousStatus>("idle");
  const [tick, setTick] = useState(0);
  const [sceneSpec, setSceneSpec] = useState<ContinuousSession["sceneSpec"]>(null);
  const [checkpoints, setCheckpoints] = useState<CheckpointSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  const harnessRef = useRef<unknown>(null);
  const frameRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const runningRef = useRef(false);

  const stop = useCallback(async () => {
    runningRef.current = false;
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const harness = harnessRef.current as { end?: (r: string) => Promise<void> } | null;
    if (harness?.end) await harness.end("stopped by user");
    setStatus("ended");
  }, []);

  const start = useCallback(async () => {
    if (!compute || !snapUrl) return;

    const {
      SnapVM,
      ContinuousSnapHarness,
      loadComputeModule,
      snapNull,
      jsonToSnapValue,
      snapValueToJSON,
      SYSCALL,
      toHex,
    } = await import("@farcaster/snap-compute");

    setError(null);
    setCheckpoints([]);
    setTick(0);

    let loaded;
    try {
      // Rejects bytecode whose header disagrees with the envelope (§3.4).
      loaded = loadComputeModule(compute);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("ended");
      return;
    }

    const sessionId = crypto.getRandomValues(new Uint8Array(32));
    // The emulator has no real cast, so the instance identity is derived from
    // the snap URL rather than from a cast hash.
    const snapCastHash = new Uint8Array(20);
    new TextEncoder().encode(snapUrl).forEach((b, i) => {
      snapCastHash[i % 20] = (snapCastHash[i % 20]! + b) & 0xff;
    });

    const vm = new SnapVM(loaded.module, {
      gasLimit: compute.gas_limit ?? 500_000,
      session: {
        sessionId,
        snapCastHash,
        fid: BigInt(fid),
        checkpointNonce: new Uint8Array(32),
        tickGasLimit: compute.tick_gas_limit ?? 20_000,
        sessionGasLimit: compute.session_gas_limit ?? 100_000_000,
      },
      syscallHandler: (index: number, args: unknown[]) => {
        switch (index) {
          case SYSCALL.SELF_CAST: {
            // The emulator has no real cast; the form's cast-text field
            // stands in for the presenting cast's text.
            const text =
              localStorage.getItem("snap-emulator-cast-text") ??
              "ARS CHE oracle 4163";
            return { type: "string" as const, value: text };
          }
          case SYSCALL.SELF_FID:
            return { type: "i64" as const, value: BigInt(fid) };
          case SYSCALL.STATE_GET: {
            const key = (args[0] as { value: string }).value;
            const stored = localStore[key];
            return stored === undefined ? snapNull() : jsonToSnapValue(stored);
          }
          case SYSCALL.STATE_SET: {
            const key = (args[0] as { value: string }).value;
            localStore[key] = snapValueToJSON(args[1] as never);
            return snapNull();
          }
          default:
            return snapNull();
        }
      },
    });

    const harness = new ContinuousSnapHarness({
      vm,
      identity: {
        snapCastHash,
        fid: BigInt(fid),
        sessionId,
        bytecodeHash: loaded.bytecodeHash,
        approval: {
          snapCastHash,
          fid: BigInt(fid),
          // The emulator does not sign with real keys, so this stands in for a
          // user-approved grant.
          capabilities: (compute.capabilities ?? []) as never,
          signature: new Uint8Array(64),
        },
      },
      clock: {
        randomBytes: (length: number) =>
          crypto.getRandomValues(new Uint8Array(length)),
        // Farcaster time: seconds since the 2021-01-01 epoch.
        now: () => Math.floor(Date.now() / 1000) - 1609459200,
      },
      baseState: {
        baseBlock: BigInt(0),
        baseStateRoot: new Uint8Array(32),
      },
      tickRate: compute.tick_rate ?? 60,
      checkpointInterval: compute.checkpoint_interval ?? 300,
      onCheckpoint: (bundle: {
        tickStart?: number;
        tickEnd?: number;
        userStateWrites: unknown[];
        sharedStateWrites: unknown[];
        embeddedMessages: unknown[];
        inputEvents?: unknown[];
        finalSessionRoot?: Uint8Array;
      }) => {
        setCheckpoints((prev) => [
          ...prev,
          {
            tickStart: bundle.tickStart ?? 0,
            tickEnd: bundle.tickEnd ?? 0,
            stateWrites:
              bundle.userStateWrites.length + bundle.sharedStateWrites.length,
            messages: bundle.embeddedMessages.length,
            inputEvents: bundle.inputEvents?.length ?? 0,
            finalSessionRoot: bundle.finalSessionRoot
              ? toHex(bundle.finalSessionRoot).slice(0, 16)
              : "",
          },
        ]);
      },
      onError: (e: Error) => setError(e.message),
    });

    harnessRef.current = harness;
    await harness.start();

    if (harness.state !== "running") {
      setStatus("ended");
      setError((prev) => prev ?? harness.reason ?? "session failed to start");
      return;
    }

    setStatus("running");
    setSceneSpec(harness.scene.toSpec());
    runningRef.current = true;
    lastFrameRef.current = performance.now();

    const frame = async (now: number) => {
      if (!runningRef.current) return;

      // Wall time decides how many ticks to run; it never enters the VM. `dt`
      // comes from tick_rate alone (§6.3).
      const elapsed = (now - lastFrameRef.current) / 1000;
      lastFrameRef.current = now;

      await harness.advance(elapsed);

      setTick(harness.tick);
      setSceneSpec(harness.scene.toSpec());

      if (harness.state !== "running") {
        runningRef.current = false;
        setStatus(harness.state as ContinuousStatus);
        return;
      }
      frameRef.current = requestAnimationFrame((t) => void frame(t));
    };

    frameRef.current = requestAnimationFrame((t) => void frame(t));
  }, [compute, fid, snapUrl, localStore]);

  // Backgrounding: a continuous snap must not assume uninterrupted execution
  // (§6.2). Suspending keeps the in-memory continuation, so resuming is free
  // and the intervening wall time is not experienced as simulation.
  useEffect(() => {
    const onVisibility = () => {
      const harness = harnessRef.current as {
        suspend?: () => void;
        resume?: () => void;
        state?: string;
      } | null;
      if (!harness) return;

      if (document.hidden) {
        harness.suspend?.();
        setStatus("suspended");
      } else if (harness.state === "suspended") {
        harness.resume?.();
        lastFrameRef.current = performance.now();
        setStatus("running");
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Tear the loop down if the component unmounts mid-session.
  useEffect(() => {
    return () => {
      runningRef.current = false;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, []);

  const setButton = useCallback((name: string, pressed: boolean) => {
    const harness = harnessRef.current as {
      queueInput?: (t: string, v: Uint8Array) => void;
    } | null;
    harness?.queueInput?.(name, Uint8Array.of(pressed ? 1 : 0));
  }, []);

  const pressButton = useCallback(
    (name: string) => setButton(name, true),
    [setButton],
  );

  const moveAxis = useCallback((name: string, value: number) => {
    const harness = harnessRef.current as {
      queueInput?: (t: string, v: Uint8Array) => void;
    } | null;
    if (!harness?.queueInput) return;
    // Quantized to i16 in units of 1/32768 so two devices sampling the same
    // physical position produce identical bytes (§6.4).
    const clamped = Math.max(-1, Math.min(1, value));
    const scaled = clamped * 32768;
    const quantized = Math.max(
      -32768,
      Math.min(32767, scaled < 0 ? -Math.round(-scaled) : Math.round(scaled)),
    );
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setInt16(0, quantized, true);
    harness.queueInput(name, bytes);
  }, []);

  return {
    status,
    tick,
    sceneSpec,
    checkpoints,
    error,
    start,
    stop,
    pressButton,
    setButton,
    moveAxis,
  };
}

/** True if a compute envelope declares continuous execution. */
export function isContinuousCompute(compute: SnapCompute | null | undefined): boolean {
  return compute?.execution_mode === "continuous";
}
