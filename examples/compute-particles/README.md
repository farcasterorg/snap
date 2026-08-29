# compute-particles

A particle fountain: a fixed pool of entities simulated at 60 Hz on the client,
spawned by user input.

```bash
npx tsx examples/compute-particles/server.ts
# then open the emulator, enter http://localhost:4446, press Start, press Spawn
```

This exists because `compute-continuous` demonstrates the continuous *shape* —
one struct, session variables, a retained scene — but not the features that
shape is for. Between them the two examples cover the compute surface.

## What only this example demonstrates

**A runtime index into a typed heap array.** `particles[i]` where `i` is a loop
variable is the §13.2 entity-pool pattern, and it lowers to a `heap_offset`
derivation plus a static field offset. `compute-continuous` only ever touches a
single struct at a known address.

**The standard library.** `sin`, `cos`, and `hypot` compute spawn directions and
speeds. These are ordinary bytecode compiled into the snap (§5.4), not opcodes,
so every implementation runs the same approximation.

**Deterministic randomness.** `@session_seed("spawn")` mixes the snap instance,
FID, session, checkpoint nonce, tick, and a domain string, so replaying a
segment reproduces the identical fountain. The domain argument is what keeps
independent streams from aliasing.

**Declared input.** The envelope declares `inputs: [{ name: "spawn", kind:
"button", label: "Spawn" }]`, so a client renders a Spawn button without being
told what this snap listens for. Pressing it enqueues an event that arrives in
the `inputs` array, tick-indexed and canonically ordered.

**Scene create and destroy.** Particles get a `ui_create` when they spawn and a
`ui_destroy` when they expire, rather than the scene being rebuilt.

**A fixed pool rather than allocation.** `free_slot()` scans for a dead
particle; a full field simply spawns fewer. Allocating per particle would churn
the heap and, with a bounded live-allocation budget, eventually fail.

**A tick budget sized to the work.** A saturated pool costs about 25,000 gas per
tick, so the snap declares `tick_gas_limit: 40000` rather than inheriting the
20,000 default and trapping once the field fills. Per-tick gas is a real design
constraint for a continuous snap, not a formality — the budget does not
accumulate between ticks (§6.8), so the worst tick is the one that has to fit.

## Indexing

`x[i]` works uniformly — arrays, maps, bytes, and typed heap arrays — with the
index written however is natural. `inputs[e]["type"]` chains an array index into
a map lookup; `seed[k]` reads a byte at a computed position; `particles[j]`
resolves to a typed heap access.

Typed heap arrays are the one case resolved at compile time rather than
dispatched at runtime, because the element type and stride are statically known.

## Files

- `snap.snapscript` — the simulation
- `server.ts` — compiles and serves the snap response
