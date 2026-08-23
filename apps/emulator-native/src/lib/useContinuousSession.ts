import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, type AppStateStatus } from "react-native";
import {
  ContinuousSnapHarness,
  SnapVM,
  SYSCALL,
  encodeAxis,
  encodeButton,
  jsonToSnapValue,
  loadComputeModule,
  snapNull,
  snapValueToJSON,
  toHex,
  type SnapValue,
} from "@farcaster/snap-compute";
import type { SnapCompute } from "../lib/snapPayload";

/**
 * Drives a continuous Snap Compute session on device (FIP §6.3).
 *
 * The harness owns the fixed-timestep loop, checkpoint construction, and
 * session lifecycle — all of it platform-independent. What this hook supplies
 * is what actually differs on a phone: the animation frame that paces it, the
 * `AppState` transitions that background it, and local stores standing in for
 * protocol state.
 *
 * The web emulator's hook is the same shape. Keeping them separate rather than
 * sharing one is deliberate: the two differ only in their platform edges, and
 * a shared version would be mostly branches on which platform it is running on.
 */

export type ContinuousStatus = "idle" | "running" | "suspended" | "ended";

export interface CheckpointSummary {
  tickStart: number;
  tickEnd: number;
  stateWrites: number;
  messages: number;
  inputEvents: number;
  finalSessionRoot: string;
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

/**
 * Random bytes for the session id and checkpoint nonces.
 *
 * Hermes ships no WebCrypto, and this app takes no crypto dependency for it.
 * The fallback is emulator-only: nothing here is signed with real keys, and a
 * client that settles checkpoints on the network must use a real CSPRNG.
 */
function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  const webcrypto = (globalThis as { crypto?: Crypto }).crypto;
  if (typeof webcrypto?.getRandomValues === "function") {
    webcrypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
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

  const harnessRef = useRef<ContinuousSnapHarness | null>(null);
  const frameRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const runningRef = useRef(false);

  const stop = useCallback(async () => {
    runningRef.current = false;
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const harness = harnessRef.current;
    if (harness) await harness.end("stopped by user");
    setStatus("ended");
  }, []);

  const start = useCallback(async () => {
    if (!compute || !snapUrl) return;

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

    const sessionId = randomBytes(32);
    // The emulator has no real cast, so the instance identity is derived from
    // the snap URL rather than from a cast hash.
    const snapCastHash = new Uint8Array(20);
    for (let i = 0; i < snapUrl.length; i++) {
      snapCastHash[i % 20] =
        (snapCastHash[i % 20]! + (snapUrl.charCodeAt(i) & 0xff)) & 0xff;
    }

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
      syscallHandler: (index: number, args: SnapValue[]) => {
        switch (index) {
          case SYSCALL.SELF_FID:
            return { type: "i64" as const, value: BigInt(fid) };
          case SYSCALL.STATE_GET: {
            const key = args[0]?.type === "string" ? args[0].value : "";
            const stored = localStore[key];
            return stored === undefined ? snapNull() : jsonToSnapValue(stored);
          }
          case SYSCALL.STATE_SET: {
            const key = args[0]?.type === "string" ? args[0].value : "";
            localStore[key] = snapValueToJSON(args[1]!);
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
        randomBytes,
        // Farcaster time: seconds since the 2021-01-01 epoch.
        now: () => Math.floor(Date.now() / 1000) - 1609459200,
      },
      baseState: { baseBlock: BigInt(0), baseStateRoot: new Uint8Array(32) },
      tickRate: compute.tick_rate ?? 60,
      checkpointInterval: compute.checkpoint_interval ?? 300,
      onCheckpoint: (bundle) => {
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
    lastFrameRef.current = Date.now();

    const frame = async () => {
      if (!runningRef.current) return;

      // Wall time decides how many ticks to run; it never enters the VM. `dt`
      // comes from tick_rate alone (§6.3).
      const now = Date.now();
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
      frameRef.current = requestAnimationFrame(() => void frame());
    };

    frameRef.current = requestAnimationFrame(() => void frame());
  }, [compute, fid, snapUrl, localStore]);

  // Backgrounding: a continuous snap must not assume uninterrupted execution
  // (§6.2). Suspending keeps the in-memory continuation, so resuming is free
  // and the intervening wall time is not experienced as simulation — which on
  // a phone is the common case, not the exception.
  useEffect(() => {
    const onChange = (next: AppStateStatus) => {
      const harness = harnessRef.current;
      if (!harness) return;

      if (next === "active") {
        if (harness.state === "suspended") {
          harness.resume();
          lastFrameRef.current = Date.now();
          setStatus("running");
        }
      } else if (harness.state === "running") {
        harness.suspend();
        setStatus("suspended");
      }
    };

    const sub = AppState.addEventListener("change", onChange);
    return () => sub.remove();
  }, []);

  // Tear the loop down if the component unmounts mid-session.
  useEffect(() => {
    return () => {
      runningRef.current = false;
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, []);

  const setButton = useCallback((name: string, pressed: boolean) => {
    harnessRef.current?.queueInput(name, encodeButton(pressed));
  }, []);

  const pressButton = useCallback(
    (name: string) => setButton(name, true),
    [setButton],
  );

  const moveAxis = useCallback((name: string, value: number) => {
    // Quantized to i16 in units of 1/32768 so two devices sampling the same
    // physical position produce identical bytes (§6.4).
    harnessRef.current?.queueInput(name, encodeAxis(value));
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
export function isContinuousCompute(
  compute: SnapCompute | null | undefined,
): boolean {
  return compute?.execution_mode === "continuous";
}
