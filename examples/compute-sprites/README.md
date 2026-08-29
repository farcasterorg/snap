# Sprites

Raster sprites on the canvas — the companion to `compute-asteroids`, which
draws everything as vector polygons.

```
npx tsx examples/compute-sprites/server.ts
```

Then open the emulator, enter `http://localhost:4449`, and press **Start**.
Push the stick to walk, **dash** for a burst, collect the coins, and keep away
from the bugs.

## Where the pixels come from

Sprites are declared once on the canvas element and drawn by name. That split is
what makes them affordable: the scene is retained, so the artwork crosses the
wire a single time and each tick's delta carries only a name, a position, and an
angle per sprite.

Two sources, both in this example:

**Inline pixel art**, carried in the snap itself. `pixels` is one hex digit per
pixel in row-major order — `0` is transparent, `1`..`f` index the sprite's own
palette. A 12x12 character is 144 characters. Written a row per line the art is
legible in the source, which is the point of an indexed format over base64:

```
"pixels":
  "000011110000" +
  "000111111000" +
  "001111111100" +
  ...
```

A snap carrying its own art needs no asset host, works offline, and stays a
single verifiable artifact.

**A URL**, for full-colour artwork at any resolution. The backdrop here is a
PNG this example's own server generates and serves at `/backdrop.png`, so the
remote path is exercised without depending on anything outside the repo. The
trade is a network dependency: the client fetches before the first frame that
uses it, and a snap whose asset host is unreachable draws a gap.

## What sprites do that polygons cannot

**Frame animation.** The coin spin and the walk cycle are name swaps driven by
the tick — `coin0`, `coin1`, `coin2`, `coin1` — so every coin on the field
shares one drawing per frame.

**Mirroring.** `flip_x` turns one walk cycle into both directions, so the
character faces where it is going without a second set of art.

**Rotation about the sprite's own centre.** Each bug points along its travel
with `rot`, in radians, the same unit the VM's trig uses.

**Full colour.** The backdrop is a gradient and a starfield, which no palette
of eight named colours would render.

## Rendering

Every renderer draws a sprite as an image, so inline pixels are expanded to a
PNG data URI at draw time — on the client, memoized, never on the wire. The
encoder is hand-rolled and dependency-free: PNG's zlib wrapper permits stored
(uncompressed) deflate blocks, so it needs only CRC-32, Adler-32, and a chunk
writer.

Inline sprites are drawn without smoothing where the renderer allows it, so
pixel art stays crisp when scaled up. The 12x12 character is drawn at 24 canvas
units.
