/**
 * Retained scene and scene deltas (FIP §4.3).
 *
 * Finite executions produce a complete UI tree with `ui.render`. Continuous
 * executions maintain a retained scene and emit deltas, because rebuilding a
 * full JSON UI tree 60 times per second is neither cheap nor necessary — a tick
 * that moves the player and two enemies emits three `ui.update` calls, not a
 * whole tree.
 *
 * **Rendering is outside the verified simulation.** Scene operations are not
 * part of the session state root and are not replayed by nodes. That is why
 * this module holds no hashing and contributes nothing to `sessionRoot()`: the
 * host may render at any rate, and may interpolate between simulation states
 * for visual smoothness, without any of it entering consensus.
 */

export type SceneOp =
  /** Establish the initial retained scene, from `init`. */
  | { op: "scene"; spec: unknown }
  /** Add an element under a parent. */
  | { op: "create"; id: string; parent: string; spec: unknown }
  /** Patch properties of an existing element. */
  | { op: "update"; id: string; props: Record<string, unknown> }
  /** Remove an element and its children. */
  | { op: "destroy"; id: string };

export interface SceneElement {
  type?: string;
  props: Record<string, unknown>;
  children: string[];
  parent: string | null;
  /** Action bindings (e.g. on.press open_url). Rendering-only, like props. */
  on?: Record<string, unknown>;
}

export class SceneError extends Error {}

/**
 * Host-side retained scene.
 *
 * §4.3 puts the scene in the host — "the host keeps the scene between ticks" —
 * so the VM only emits deltas and never holds a scene graph. This class is what
 * a client uses to fold those deltas into something renderable.
 *
 * Because none of this is verified, a malformed delta is a client-side error
 * rather than a consensus failure: an update naming an unknown element is a bug
 * in the snap, and surfacing it as an exception beats silently dropping the
 * mutation and rendering a scene that diverges from what the program believes.
 */
export class RetainedScene {
  private elements = new Map<string, SceneElement>();
  private rootId: string | null = null;

  /** Element ids currently in the scene. */
  get size(): number {
    return this.elements.size;
  }

  get root(): string | null {
    return this.rootId;
  }

  get(id: string): SceneElement | undefined {
    return this.elements.get(id);
  }

  has(id: string): boolean {
    return this.elements.has(id);
  }

  apply(op: SceneOp): void {
    switch (op.op) {
      case "scene":
        this.setScene(op.spec);
        break;
      case "create":
        this.create(op.id, op.parent, op.spec);
        break;
      case "update":
        this.update(op.id, op.props);
        break;
      case "destroy":
        this.destroy(op.id);
        break;
    }
  }

  applyAll(ops: readonly SceneOp[]): void {
    for (const op of ops) this.apply(op);
  }

  private setScene(spec: unknown): void {
    this.elements.clear();
    this.rootId = null;

    if (spec == null || typeof spec !== "object") {
      throw new SceneError("ui.scene requires a spec object");
    }
    const { root, elements } = spec as {
      root?: unknown;
      elements?: Record<string, unknown>;
    };
    if (typeof root !== "string") {
      throw new SceneError("ui.scene spec requires a string root");
    }
    if (elements == null || typeof elements !== "object") {
      throw new SceneError("ui.scene spec requires an elements map");
    }

    for (const [id, raw] of Object.entries(elements)) {
      const element = raw as { type?: string; props?: Record<string, unknown>; children?: string[]; on?: Record<string, unknown> };
      this.elements.set(id, {
        type: element.type,
        props: { ...(element.props ?? {}) },
        children: [...(element.children ?? [])],
        parent: null,
        ...(element.on ? { on: { ...element.on } } : {}),
      });
    }

    // Link parents from the declared children, so `destroy` can cascade.
    for (const [id, element] of this.elements) {
      for (const childId of element.children) {
        const child = this.elements.get(childId);
        if (child) child.parent = id;
      }
    }

    if (!this.elements.has(root)) {
      throw new SceneError(`ui.scene root "${root}" is not among its elements`);
    }
    this.rootId = root;
  }

  private create(id: string, parent: string, spec: unknown): void {
    if (this.elements.has(id)) {
      throw new SceneError(`ui.create: element "${id}" already exists`);
    }
    const parentElement = this.elements.get(parent);
    if (!parentElement) {
      throw new SceneError(`ui.create: parent "${parent}" does not exist`);
    }
    const element = (spec ?? {}) as {
      type?: string;
      props?: Record<string, unknown>;
      children?: string[];
      on?: Record<string, unknown>;
    };
    this.elements.set(id, {
      type: element.type,
      props: { ...(element.props ?? {}) },
      children: [...(element.children ?? [])],
      parent,
      ...(element.on ? { on: { ...element.on } } : {}),
    });
    parentElement.children.push(id);
  }

  private update(id: string, props: Record<string, unknown>): void {
    const element = this.elements.get(id);
    if (!element) {
      throw new SceneError(`ui.update: element "${id}" does not exist`);
    }
    // A patch, not a replacement: a tick that moves the player sends only the
    // changed coordinates.
    Object.assign(element.props, props);
  }

  private destroy(id: string): void {
    const element = this.elements.get(id);
    if (!element) {
      throw new SceneError(`ui.destroy: element "${id}" does not exist`);
    }
    if (element.parent !== null) {
      const parent = this.elements.get(element.parent);
      if (parent) {
        const at = parent.children.indexOf(id);
        if (at >= 0) parent.children.splice(at, 1);
      }
    }
    // Children go with the parent (§4.3: "remove an element and its children").
    const stack = [id];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const node = this.elements.get(current);
      if (!node) continue;
      stack.push(...node.children);
      this.elements.delete(current);
    }
    if (this.rootId === id) this.rootId = null;
  }

  /** The scene as a json-render spec, for handing to a renderer. */
  toSpec(): { root: string | null; elements: Record<string, unknown> } {
    const elements: Record<string, unknown> = {};
    for (const [id, element] of this.elements) {
      elements[id] = {
        ...(element.type !== undefined ? { type: element.type } : {}),
        props: { ...element.props },
        ...(element.children.length > 0 ? { children: [...element.children] } : {}),
        ...(element.on ? { on: { ...element.on } } : {}),
      };
    }
    return { root: this.rootId, elements };
  }
}
