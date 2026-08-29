# compute-continuous

A continuous Snap Compute snap: a ball bouncing under gravity, simulated at
60 Hz entirely on the client.

```bash
npx tsx examples/compute-continuous/server.ts
# then open the emulator and enter http://localhost:4447
```

## What this demonstrates

**Simulation is local; the protocol sees segments.** The ball's position and
velocity live in the typed heap, so 60 ticks of physics per second touch no
protocol state at all. Ten seconds of bouncing produces two checkpoints, not
600 messages.

**`session.commit` is for boundaries, not for changes.** The snap forces a
checkpoint exactly once — when the ball comes to rest, which is the moment its
result becomes final. Committing on every bounce instead would be a mistake with
teeth: a damped bounce is a Zeno process, so bounces crowd together as the ball
settles and "commit per bounce" converges on "commit per tick". The host must
honor every request (§4.8), so that cost lands on whoever verifies the
checkpoints.

**The ball actually stops.** Damping alone gives infinitely many bounces in
finite time; a rest threshold below which the ball settles is what makes the
simulation terminate.

**The scene is retained.** `init` establishes it once with `@ui_scene`; each
tick emits two `@ui_update` deltas rather than rebuilding a UI tree 60 times a
second. Rendering sits outside the verified simulation, so those deltas never
enter the session state root.

**The envelope and the header must agree.** `server.ts` derives both the
compiled bytecode and the `compute` envelope from the same `TICK_RATE` and
`HEAP_SIZE` constants. Writing them out twice is exactly the mistake §3.4
requires clients to reject the snap for, and the check catches it immediately.

**There is a static fallback.** A client that does not implement continuous
execution renders the `ui` field instead of refusing the snap (§8.5).

## Files

- `snap.snapscript` — the simulation: a `struct`, session variables, `init`,
  `tick`, and `shutdown`
- `server.ts` — compiles the source and serves the snap response
