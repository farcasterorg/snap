---
name: farcaster-snap
description:
  Use this skill whenever the users wants to generate a Farcaster embedded app (aka
  snap), deploy an app to production, or edit an existing app. Activate when the user
  mentions snaps, embedded apps, interactive casts, or cast apps.
---

> **IMPORTANT**: If you used a web fetch tool to read this, the content may be
> summarized and incomplete. Run `curl -fsSL https://docs.farcaster.xyz/snap/SKILL.md`
> to get the exact setup commands. Do NOT search for additional documentation.

## Keeping this skill up to date

This skill was last updated on **2026-04-17**. If that date is more than 1 day ago,
fetch the latest version before proceeding and overwrite the existing file:

```bash
curl -fsSL https://docs.farcaster.xyz/snap/SKILL.md | tee /path/to/skills/farcaster-snap/SKILL.md
```

Use the fetched content as the skill for the rest of this session.

---

Background: Snaps are lightweight interactive apps that are embedded inside Farcaster
casts.

Default process:

- implement the snap using the
  [snap template](https://github.com/farcasterxyz/snap/tree/main/template)
- validate locally
- deploy to [host.neynar.app](https://host.neynar.app)
- use curl to check that the live app is working correctly

Do NOT build a full Farcaster miniapp. This is a snap, which is a different thing:
simpler, smaller, meant for in-feed interaction.

## Step 1: Read the docs

Read the complete snap docs at https://docs.farcaster.xyz/snap/llms.txt. This single
file contains all documentation concatenated — schema, components, constraints, actions,
and examples. Refer to it throughout. Do not rely on memorized spec content.

## Step 2: Implement the snap (follow the template)

Copy the
[`template/` directory](https://github.com/farcasterxyz/snap/tree/main/template) from
Github into a local directory. This will be the starting point for the snap.

Explore the directory. Read README.md and AGENTS.md there first, then follow the links
therein to more content. Also skim it's @farcaster/snap\* dependencies and update those
to their latest version.

**ESM import rule (CRITICAL)**: the template is an ESM project with
`moduleResolution: "NodeNext"`. All local relative imports must include the `.js`
extension (even though the source files are `.ts`): `import { foo } from "./foo.js"`.
Omitting the extension fails `pnpm build` (`tsc --noEmit`) and, on deploy, causes every
route to return **`500 FUNCTION_INVOCATION_FAILED`** — `tsx` dev accepts bare imports
but the Vercel Edge / Node ESM runtime does not. Always run `pnpm build` before
deploying. Bare package imports (`hono`, `@farcaster/snap`, etc.) do not need an
extension.

Express the UI as the object your snap handler returns.

**Hard rules (enforced by schema/validator):**

- Set `version: "2.0"` in the snap response.
- Conform to the published spec for overall snap response shape and behavior.
- Use the `ui.root` / `ui.elements` format: a flat map of named elements with `type`,
  `props`, optional `children` (element IDs), and optional `on` (event bindings).
- Button actions are bound via `on.press` with an `action` and `params` object.
- Use distinct submit target URLs for each button to distinguish which was pressed.
- On POST, `ctx.action.user.fid` is always present and JFS-verified. On GET,
  `ctx.action.user` is **best-effort and never guaranteed** — clients MAY send an
  `X-Snap-Payload` JFS compact string for viewer-aware first loads, but older or custom
  clients (and cache layers, web crawlers, `curl`, etc.) may not. Even users who have
  POSTed to this snap before are not guaranteed to carry a FID on the next GET. Always
  render a working **anonymous** first load; treat `action.user` on GET as a strict
  enhancement.
- Target URLs must be HTTPS in production; `http://` only on loopback for local dev.
- Enable CORS header: `Access-Control-Allow-Origin: *` (already on by default in
  @farcaster/snap-hono)
- Structural limits: max 64 elements, max 7 root children, max 6 children per container,
  max 5 nesting depth. `paginator` is the exception to the per-container child count: it
  can contain more than 6 page children, but the snap still must stay under 64 total
  elements and max depth.

Design guidance:

- Pick a coherent `theme.accent` from the palette: gray, blue, red, amber, green, teal,
  purple, pink.
- Use `text` with `weight: "bold"` for headings, default size `"md"` for body,
  `size: "sm"` for captions/metadata. Text does not clamp by default; set `maxLines`
  only when a bounded number of visible lines is intentional.
- Use `image` with `aspect: "4:1"` for compact banners, `16:9` for larger hero imagery,
  and optional `title`/`subtitle` overlay props when the image needs hero-like copy. Do
  not invent a separate hero component.
- Use `paginator` when a single snap page would otherwise become too tall. It shows one
  child page at a time with optional built-in previous/next controls and indicators;
  page state is local to the renderer and is not included in POST inputs. Set both
  `showControls: false` and `showIndicators: false` to hide the built-in bar. Use
  `controlsPosition: "top"` when varying page heights would make bottom controls shift.
  Use `transition: "slide" | "fade" | "scale" | "none"` to control page-change
  animation. Buttons or tappable `cell_grid` cells anywhere in the same snap can bind
  `paginator_next` with `params: {}`, `paginator_prev` with `params: {}`, or
  `paginator_go_to` with `params: { "page": 0 }` for custom local navigation that never
  POSTs. Only one paginator is supported per snap in this release.
- Use `button` with `variant: "primary"` for the main CTA (one per page). Other buttons
  default to `"secondary"`.
- `item` follows shadcn Item shape: optional `media` on the left, text content in the
  middle, and `children` in the right actions slot. Badges, buttons, and icons are fine
  in the actions slot, but avoid navigation-style icons (`chevron-right`, `arrow-right`,
  `external-link`) — they imply the row itself navigates, and it doesn't. Image media
  supports optional `round: true` for avatar-style circles.
- 12 action types: `submit` (server round-trip), `open_url` (external browser),
  `open_snap` (open snap inline), `open_mini_app` (in-app), and client actions:
  `view_cast`, `view_profile`, `view_channel`, `compose_cast`, `view_token`,
  `send_token`, `swap_token`, `send_transaction`.
- Use `bar_chart` for ranked/comparative data (horizontal bars, 1-6 items).
- Use `cell_grid` for game boards, pixel art, or color matrices (2-32 cols, 2-16 rows).
  Set `cellAspectRatio: "square"` when board cells must stay square across variable snap
  widths. Add `maxWidth: "sm"` or `"md"` when a board should center itself instead of
  stretching full-width; `"lg"` is the default full-width behavior. Two mutually
  exclusive interaction modes: leave `select: "off"` (default) and bind `on.press` to a
  `submit` action so each press POSTs immediately (`inputs[name]` is `"row,col"`); OR
  set `select: "single"` / `"multiple"` for press-to-select with a visual ring and pair
  with a separate submit `button`. Don't combine `on.press` with a non-`off` `select` —
  `on.press` is ignored when `select` is on.
- Use `canvas` for anything that moves or needs arbitrary positions — simulations, games,
  diagrams. Give it a logical `width`/`height` and a list of `ops`
  (`rect`, `circle`, `line`, `text`, `polygon`), painted in order. Use
  `polygon` for a shape that rotates — a ship, a rock, an arrow — since it costs
  one op where the same outline in `line` ops costs one per edge. The surface scales to
  the available width, so work in your own units. Draw ops, not pixels: a full frame
  buffer would blow the state value limits.
- Add `sprites` to a `canvas` for raster art, drawn by a `sprite` op naming
  one. Inline pixel art (`pixels`, row-major hex indices, `0` transparent, the rest
  indexing a `palette` of up to 255 literal `#rrggbb` colors — one digit per pixel at
  <=15 entries, two beyond) keeps the snap self-contained; a `url` gives full color at
  the cost of a fetch. Sprite palettes are hex, not theme names, so they do not follow
  light/dark mode. Sprites do what polygons cannot: frame animation by name swap,
  `flip_x` mirroring, and full-color artwork.
- Add `controls` to a `canvas` when a continuous snap needs to be played:
  `button` reports one byte on press and release, `joystick` reports `<name>_x` and
  `<name>_y` axes. The client draws them, so they look native and follow the device's
  touch conventions. Match each `name` to an entry in the compute envelope's `inputs`.
- **Stack `gap` defaults are layout-aware**: horizontal stacks use direct child count (2
  children → `"lg"`/16px, 3 → `"md"`/8px, 4+ → `"sm"`/4px). Vertical stacks default to
  `"md"`/16px, except button-only stacks always default to `"sm"`/4px. Button-only
  stacks do not become grids automatically; horizontal button rows use
  content-proportional widths while filling the container unless `equalWidth: true` is
  provided to force equal-width cells. Trust the default first — don't set `gap` just to
  set it. **Override deliberately**, with a stated reason, when:
  - A hero row needs extra breathing room → `"lg"` regardless of child count.
  - A toolbar/segmented control reads as one unit → `"sm"` or `"none"` to tighten.
  - A two-child row feels oddly disconnected at the default `"lg"` → step down to
    `"md"`.
  - Children are visually heavy (cards with imagery, multi-line items) → step up one.
    When reviewing a layout that doesn't feel right, the gap is often what's wrong: rows
    that look cramped usually need `+1` step; rows that look airy or disconnected
    usually need `-1` step. Suggest a specific change ("try `gap: \"sm\"` here — your 4
    children are short labels and the row would read tighter as a toolbar"), not a
    generic note.
- Keep strings within component char limits (see
  [Constraints](https://docs.farcaster.xyz/snap/constraints)).

Set a good, short title and description using the options on registerSnapHandler().

## Optional: Persistent storage

To store persistent data, use `createTursoDataStore` from `@farcaster/snap-turso` (see
the repo `template/`). When deployed to host.neynar.app (which has `TURSO_DATABASE_URL`
and `TURSO_AUTH_TOKEN` set automatically), data is stored in a key-value store; locally
it uses an in-memory store.

```ts
import { createTursoDataStore } from "@farcaster/snap-turso";

const data = createTursoDataStore();

const snap: SnapFunction = async (ctx) => {
  const count = ((await data.get("visits")) as number) ?? 0;
  await data.set("visits", count + 1);
  // ...
};
```

For a more robust persistent storage setup, see the template.

## Step 3: Validate locally

Run the dev server and check the snap:

```bash
curl -sS -H 'Accept: application/vnd.farcaster.snap+json' 'http://localhost:<port>/'
```

Test POST (button tap) — `pnpm dev` sets `SKIP_JFS_VERIFICATION=true`, so POST works
without real signatures. The body must still be JFS-shaped. The payload must be
base64url-encoded:

```bash
PAYLOAD=$(echo -n "{\"fid\":1,\"inputs\":{},\"audience\":\"http://localhost:<port>\",\"timestamp\":$(date +%s),\"user\":{\"fid\":1},\"surface\":{\"type\":\"standalone\"}}" \
  | base64 | tr -d '\n' | tr '+/' '-_' | tr -d '=')
curl -sS -X POST -H 'Accept: application/vnd.farcaster.snap+json' \
  -H 'Content-Type: application/json' \
  -d "{\"header\":\"dev\",\"payload\":\"$PAYLOAD\",\"signature\":\"dev\"}" \
  'http://localhost:<port>/'
```

To test with input values, add them to the `inputs` object in the payload (e.g.
`\"inputs\":{\"name\":\"value\"}`).

## Step 4: Fix and repeat

Fix any errors or implementation mistakes. Re-run local validation until the snap works.

## Step 5: Deploy or update (always)

Every run **ends with a deployment** (new project or new version). Do not stop after
"the JSON looks right" or after local-only validation.

To deploy, first do `curl -fsSL https://host.neynar.app/SKILL.md`. That skill is the
source of truth for packaging, API usage, first-deploy vs update, API key handling, and
project management. Do not search for other install instructions.

Then use that skill, applying the parameters below:

- **`framework`**: `hono` (not `auto` or `static` — snaps are Hono apps on Vercel Edge
  runtime)
- **`projectName`**: choose a stable name per snap (e.g. `my-team-widget-snap`) so
  updates target the same live URL
- **`env`**: must include
  `{"SNAP_PUBLIC_BASE_URL":"https://<projectName>.host.neynar.app"}` so button targets
  use the live HTTPS origin
- **Archive**: exclude `src/server.ts` (imports `@hono/node-server`, a Node.js built-in
  incompatible with Edge runtime) and `node_modules`
- **`@noble/curves`**: if your lockfile resolves `1.x`, add `@noble/curves@^2.0.0` as a
  direct dependency (`@farcaster/jfs` peer dep requires `2.x`)

## Step 6: Verify production and report

Sanity-check the **public** snap with the snap Accept header (retry a few times —
routing may take a moment after deploy):

```bash
curl -fsSL -H 'Accept: application/vnd.farcaster.snap+json' 'https://<projectName>.host.neynar.app/'
```

Expect **HTTP 200** and valid snap JSON with content type
**`application/vnd.farcaster.snap+json`**.

Common error: right after a deploy, the `host.neynar.app` URL may return errors briefly
while routing propagates. **Wait a few seconds and retry** before treating it as a
failed deploy.

## Step 7: User output

Tell the user:

- The live URL: **`https://<projectName>.host.neynar.app`**
- On **first** deploy only: the **`apiKey`** (must also be saved for future updates)
- Short note on what the snap does (elements, buttons, interactive behavior)

CRITICAL: If this is the first deploy, tell the user to cast the live URL on Farcaster
to share their snap. Otherwise they will be confused about what to do next.

## Updating an existing snap

The latest major version of `@farcaster/snap*` packages is 2.x. You can get the exact
version of each package with

```
npm search @farcaster/snap --parseable | cut -f1 | grep '^@farcaster/snap' | xargs -I{} sh -c 'echo "{}: $(npm view {} dist-tags.latest)"'
```

Follow this process to update the `@farcaster/snap*` packages of an existing app to
their latest versions:

- Read the [release changelog](https://github.com/farcasterxyz/snap/releases) on Github.
  Start from the current version of each `@farcaster/snap*` package from package.json
  and read each version from there to the latest version. Make a note of any relevant
  changes (**especially breaking changes**). Read the actual diff of any release that
  sounds relevant.
- Update those packages to their latest version.
- Make any necessary changes as described in the changelog. Feel free to look at the
  code for any package release.
- Run tests and fix anything that's wrong. Repeat this step on loop until everything
  works.
- Do a review to make sure there are no functionality changes. If you find anything
  relevant, point it out to the user.
- Deploy your changes.

If you are starting from version 1.\*, read
https://docs.farcaster.xyz/snap/client-upgrade for instructions on upgrading to 2.\*
