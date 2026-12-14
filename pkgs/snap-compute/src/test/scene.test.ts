import { describe, it, expect } from "vitest";
import { assemble } from "../assembler.js";
import { decodeBytecode } from "../bytecode.js";
import { SnapVM, type SessionConfig } from "../vm.js";
import { RetainedScene, SceneError, type SceneOp } from "../scene.js";
import { snapNull } from "../types.js";
import { toHex } from "../crypto/sha256.js";

const SESSION: SessionConfig = {
  sessionId: new Uint8Array(32).fill(7),
  snapCastHash: new Uint8Array(20).fill(3),
  fid: 1234n,
  checkpointNonce: new Uint8Array(32).fill(9),
  tickGasLimit: 20_000,
  sessionGasLimit: 100_000_000,
};

/**
 * Continuous module with an `init` that establishes a scene and a `tick` that
 * emits deltas.
 */
function sceneVM(opts: { init?: string; tick?: string } = {}) {
  const source = `
    .mode continuous
    .tick_rate 60
    .const "tick"
    .const "init"
    .const "world"
    .const "player"
    .const "enemy"
    .const "root"
    .const "elements"

    .func init 0 2
      ${opts.init ?? "nop"}
      ret
    .end

    .func tick 3 2
      ${opts.tick ?? "nop"}
      ret
    .end
  `;
  const mod = decodeBytecode(assemble(source));
  const vm = new SnapVM(mod, {
    gasLimit: 500_000,
    session: SESSION,
    syscallHandler: () => snapNull(),
  });
  return { vm };
}

/** Assemble a one-entry map literal onto the stack. `map_new` pops key then value. */
function propsMap(key: number, value: number) {
  return `push_str ${key}\npush_i64 ${value}\nmap_new 1`;
}

/**
 * A minimal valid scene spec: `{ root: "world", elements: { world: {} } }`.
 * Constant 5 is "root", 6 is "elements", 2 is "world".
 */
const SCENE_SPEC = `
  push_str 5
  push_str 2
  push_str 6
  push_str 2
  map_new 0
  map_new 1
  map_new 2
`;

describe("scene syscalls (§4.3)", () => {
  it("records ui.scene from init", async () => {
    const { vm } = sceneVM({
      init: `
        ${SCENE_SPEC}
        syscall 0x0202
        pop
      `,
    });
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect(result.sceneOps).toHaveLength(1);
    expect(result.sceneOps[0]!.op).toBe("scene");
  });

  it("records create, update and destroy deltas from a tick", async () => {
    const { vm } = sceneVM({
      tick: `
        push_str 3
        push_str 2
        map_new 0
        syscall 0x0203
        pop

        push_str 3
        ${propsMap(2, 42)}
        syscall 0x0204
        pop

        push_str 3
        syscall 0x0205
        pop
      `,
    });
    const result = await vm.tick(0);
    expect(result.success, result.error).toBe(true);
    expect(result.sceneOps.map((o) => o.op)).toEqual(["create", "update", "destroy"]);
  });

  it("emits one update per changed element rather than a whole tree", async () => {
    const { vm } = sceneVM({
      tick: `
        push_str 3
        ${propsMap(2, 481)}
        syscall 0x0204
        pop
        push_str 4
        ${propsMap(2, 731)}
        syscall 0x0204
        pop
      `,
    });
    const result = await vm.tick(0);
    expect(result.sceneOps).toHaveLength(2);
    expect(result.sceneOps.every((o) => o.op === "update")).toBe(true);
  });

  it("charges the §4.3 gas costs", async () => {
    const update = sceneVM({
      tick: `push_str 3\n${propsMap(2, 1)}\nsyscall 0x0204\npop`,
    });
    const create = sceneVM({
      tick: `push_str 3\npush_str 2\n${propsMap(2, 1)}\nsyscall 0x0203\npop`,
    });
    const a = await update.vm.tick(0);
    const b = await create.vm.tick(0);
    // create is 200 gas and update is 50, a difference of 150. create also
    // takes a third operand (the parent id), costing one more push.
    expect(b.gasUsed - a.gasUsed).toBe(150 + 1);
  });

  it("clears the delta log between ticks", async () => {
    const { vm } = sceneVM({
      tick: `push_str 3\n${propsMap(2, 1)}\nsyscall 0x0204\npop`,
    });
    const first = await vm.tick(0);
    const second = await vm.tick(1);
    expect(first.sceneOps).toHaveLength(1);
    expect(second.sceneOps).toHaveLength(1);
  });

  it("rejects a non-string element id", async () => {
    const { vm } = sceneVM({
      tick: `push_i64 5\n${propsMap(2, 1)}\nsyscall 0x0204\npop`,
    });
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ui\.update id must be a string, got i64/);
  });

  it("rejects a non-map props argument", async () => {
    const { vm } = sceneVM({ tick: `push_str 3\npush_i64 1\nsyscall 0x0204\npop` });
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ui\.update requires a props map/);
  });
});

describe("scene mode gating (§4.3)", () => {
  it("traps ui.scene, ui.create, ui.update and ui.destroy in finite mode", async () => {
    const cases: Array<[string, string]> = [
      ["0x0202", "ui_scene"],
      ["0x0203", "ui_create"],
      ["0x0204", "ui_update"],
      ["0x0205", "ui_destroy"],
    ];
    for (const [opcode, name] of cases) {
      const mod = decodeBytecode(
        assemble(`
          .const "main"
          .const "x"
          .func main 0 0
            push_str 1
            push_str 1
            push_str 1
            syscall ${opcode}
            pop
            ret
          .end
        `),
      );
      const vm = new SnapVM(mod, { gasLimit: 50_000 });
      const result = await vm.execute("main", []);
      expect(result.success, `${name} should trap in finite mode`).toBe(false);
      expect(result.error).toMatch(
        new RegExp(`${name} is not permitted in a finite execution`),
      );
    }
  });

  it("traps ui.render in a continuous tick", async () => {
    const { vm } = sceneVM({ tick: `push_null\nsyscall 0x0200\npop` });
    const result = await vm.tick(0);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ui_render is not permitted in a tick/);
  });

  it("allows ui.scene inside a tick, for level transitions", async () => {
    // Replacing the scene mid-session is a legitimate operation and nothing in
    // consensus depends on it, since scene state is outside the verified
    // surface (§4.3).
    const { vm } = sceneVM({ tick: `${SCENE_SPEC}\nsyscall 0x0202\npop` });
    const result = await vm.tick(0);
    expect(result.success, result.error).toBe(true);
    expect(result.sceneOps.map((o) => o.op)).toEqual(["scene"]);
  });

  it("lets a host swap scenes without losing the session", async () => {
    const { vm } = sceneVM({
      init: `${SCENE_SPEC}\nsyscall 0x0202\npop`,
      tick: `${SCENE_SPEC}\nsyscall 0x0202\npop`,
    });
    await vm.initSession();
    const scene = new RetainedScene();
    const result = await vm.tick(0);
    scene.applyAll(result.sceneOps);
    expect(scene.root).toBe("world");
  });

  it("allows ui.create and ui.update in init as well as tick", async () => {
    const { vm } = sceneVM({
      init: `push_str 3\npush_str 2\n${propsMap(2, 1)}\nsyscall 0x0203\npop`,
    });
    const result = await vm.initSession();
    expect(result.success, result.error).toBe(true);
    expect(result.sceneOps.map((o) => o.op)).toEqual(["create"]);
  });
});

describe("rendering stays outside the verified simulation (§4.3)", () => {
  it("does not let scene deltas change the session state root", async () => {
    const quiet = sceneVM({ tick: `nop` });
    const noisy = sceneVM({
      tick: `push_str 3\n${propsMap(2, 999)}\nsyscall 0x0204\npop`,
    });

    await quiet.vm.tick(0);
    await noisy.vm.tick(0);

    // The noisy tick emitted a delta; the roots must still agree, because UI
    // output is not part of the verified surface.
    expect(toHex(noisy.vm.sessionRoot())).toBe(toHex(quiet.vm.sessionRoot()));
  });
});

describe("RetainedScene", () => {
  const baseScene: SceneOp = {
    op: "scene",
    spec: {
      root: "world",
      elements: {
        world: { type: "stack", props: {}, children: ["player"] },
        player: { type: "image", props: { x: 0, y: 0 } },
      },
    },
  };

  it("establishes a scene and links parents", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    expect(scene.root).toBe("world");
    expect(scene.size).toBe(2);
    expect(scene.get("player")!.parent).toBe("world");
  });

  it("patches properties rather than replacing them", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({ op: "update", id: "player", props: { x: 481 } });
    expect(scene.get("player")!.props).toEqual({ x: 481, y: 0 });
  });

  it("adds elements under a parent", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({
      op: "create",
      id: "enemy",
      parent: "world",
      spec: { type: "image", props: { x: 731 } },
    });
    expect(scene.get("world")!.children).toEqual(["player", "enemy"]);
    expect(scene.get("enemy")!.parent).toBe("world");
  });

  it("removes an element and its children", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({ op: "create", id: "gun", parent: "player", spec: { props: {} } });
    expect(scene.size).toBe(3);
    scene.apply({ op: "destroy", id: "player" });
    expect(scene.has("player")).toBe(false);
    expect(scene.has("gun")).toBe(false);
    expect(scene.get("world")!.children).toEqual([]);
  });

  it("surfaces a delta naming an unknown element", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    expect(() => scene.apply({ op: "update", id: "ghost", props: {} })).toThrow(
      SceneError,
    );
    expect(() => scene.apply({ op: "destroy", id: "ghost" })).toThrow(SceneError);
    expect(() =>
      scene.apply({ op: "create", id: "x", parent: "ghost", spec: {} }),
    ).toThrow(/parent "ghost" does not exist/);
  });

  it("refuses to create a duplicate id", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    expect(() =>
      scene.apply({ op: "create", id: "player", parent: "world", spec: {} }),
    ).toThrow(/already exists/);
  });

  it("validates the scene spec", () => {
    const scene = new RetainedScene();
    expect(() => scene.apply({ op: "scene", spec: null })).toThrow(/requires a spec object/);
    expect(() => scene.apply({ op: "scene", spec: { elements: {} } })).toThrow(
      /requires a string root/,
    );
    expect(() => scene.apply({ op: "scene", spec: { root: "a" } })).toThrow(
      /requires an elements map/,
    );
    expect(() =>
      scene.apply({ op: "scene", spec: { root: "missing", elements: {} } }),
    ).toThrow(/is not among its elements/);
  });

  it("replaces the whole scene on a second ui.scene", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({
      op: "scene",
      spec: { root: "menu", elements: { menu: { props: {} } } },
    });
    expect(scene.root).toBe("menu");
    expect(scene.size).toBe(1);
  });

  it("renders back to a json-render spec", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({ op: "update", id: "player", props: { x: 10 } });
    const spec = scene.toSpec();
    expect(spec.root).toBe("world");
    expect((spec.elements.player as { props: unknown }).props).toEqual({ x: 10, y: 0 });
  });

  it("preserves on action bindings through scene retention", () => {
    const scene = new RetainedScene();
    scene.apply({
      op: "scene",
      spec: {
        root: "world",
        elements: {
          world: { type: "stack", props: {}, children: ["cta"] },
          cta: {
            type: "button",
            props: { label: "Open" },
            on: {
              press: {
                action: "open_url",
                params: { target: "https://example.com" },
              },
            },
          },
        },
      },
    });
    expect(scene.get("cta")!.on).toEqual({
      press: { action: "open_url", params: { target: "https://example.com" } },
    });
    const spec = scene.toSpec();
    expect((spec.elements.cta as { on: unknown }).on).toEqual({
      press: { action: "open_url", params: { target: "https://example.com" } },
    });
  });

  it("preserves on action bindings on created elements", () => {
    const scene = new RetainedScene();
    scene.apply(baseScene);
    scene.apply({
      op: "create",
      id: "cta",
      parent: "world",
      spec: {
        type: "button",
        props: { label: "Open" },
        on: { press: { action: "submit", params: { target: "cta" } } },
      },
    });
    const spec = scene.toSpec();
    expect((spec.elements.cta as { on: unknown }).on).toEqual({
      press: { action: "submit", params: { target: "cta" } },
    });
  });

  it("folds a VM delta log into a scene", async () => {
    const { vm } = sceneVM({
      init: `
        ${SCENE_SPEC}
        syscall 0x0202
        pop
      `,
      tick: `
        push_str 3
        push_str 2
        map_new 0
        syscall 0x0203
        pop
        push_str 3
        ${propsMap(2, 7)}
        syscall 0x0204
        pop
      `,
    });

    const scene = new RetainedScene();
    const initResult = await vm.initSession();
    scene.applyAll(initResult.sceneOps);
    expect(scene.root).toBe("world");

    const tickResult = await vm.tick(0);
    scene.applyAll(tickResult.sceneOps);
    expect(scene.has("player")).toBe(true);
    expect(scene.get("player")!.props).toEqual({ world: 7 });
  });
});

describe("ui.render reporting (§4.3)", () => {
  it("reports whether an entrypoint rendered", async () => {
    const rendered = decodeBytecode(
      assemble(`
        .const "main"
        .func main 0 0
          push_null
          syscall 0x0200
          pop
          ret
        .end
      `),
    );
    const silent = decodeBytecode(
      assemble(`.const "main"\n.func main 0 0\nret\n.end`),
    );

    const a = await new SnapVM(rendered, { gasLimit: 50_000 }).execute("main", []);
    const b = await new SnapVM(silent, { gasLimit: 50_000 }).execute("main", []);

    // The VM reports the fact; the host enforces exactly-once for entrypoints,
    // because an exported function called via snap.call renders nothing.
    expect(a.renderCalled).toBe(true);
    expect(b.renderCalled).toBe(false);
  });

  it("still rejects a second render call", async () => {
    const mod = decodeBytecode(
      assemble(`
        .const "main"
        .func main 0 0
          push_null
          syscall 0x0200
          pop
          push_null
          syscall 0x0200
          pop
          ret
        .end
      `),
    );
    const result = await new SnapVM(mod, { gasLimit: 50_000 }).execute("main", []);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/called more than once/);
  });
});
