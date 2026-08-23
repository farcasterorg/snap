import { describe, it, expect } from "vitest";
import { snapPageStructureKey } from "../src/page-structure-key";

/**
 * Guards the reason an on-canvas joystick reported its first touch and then
 * went deaf: the renderer remounted its whole tree on every scene delta, so the
 * element handling the gesture was destroyed between `pointerdown` and
 * `pointermove`. Nothing about the rendered frame looked wrong, which is why
 * this needs a test rather than an eye.
 */
const sceneAt = (ballY: number) => ({
  root: "stage",
  elements: {
    stage: { type: "stack", props: { gap: "sm" }, children: ["field", "readout"] },
    field: {
      type: "canvas",
      props: {
        width: 320,
        height: 240,
        ops: [{ op: "circle", x: 160, y: ballY, r: 8, color: "purple" }],
        controls: [{ control: "joystick", name: "aim", x: 40, y: 200, r: 30 }],
      },
    },
    readout: { type: "text", props: { content: `y ${ballY}` } },
  },
});

describe("page structure key", () => {
  it("is stable across the prop patches a tick produces", () => {
    // Every tick serializes the retained scene afresh, so object identity
    // always differs. Only the structure is allowed to decide a remount.
    const a = sceneAt(20);
    const b = sceneAt(174);
    expect(a).not.toBe(b);
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    expect(snapPageStructureKey(a)).toBe(snapPageStructureKey(b));
  });

  it("changes when the page does", () => {
    const page = {
      root: "main",
      elements: {
        main: { type: "stack", props: {}, children: ["title"] },
        title: { type: "text", props: { content: "hello" } },
      },
    };
    expect(snapPageStructureKey(page)).not.toBe(snapPageStructureKey(sceneAt(20)));
  });

  it("changes when an element is added, removed, or retyped", () => {
    const base = sceneAt(20);
    const key = snapPageStructureKey(base);

    const added = sceneAt(20);
    (added.elements as Record<string, unknown>).banner = { type: "text", props: {} };
    expect(snapPageStructureKey(added)).not.toBe(key);

    const removed = sceneAt(20);
    delete (removed.elements as Record<string, unknown>).readout;
    expect(snapPageStructureKey(removed)).not.toBe(key);

    const retyped = sceneAt(20);
    (retyped.elements as Record<string, { type: string }>).readout.type = "badge";
    expect(snapPageStructureKey(retyped)).not.toBe(key);
  });

  it("changes when the root does", () => {
    const moved = { ...sceneAt(20), root: "field" };
    expect(snapPageStructureKey(moved)).not.toBe(snapPageStructureKey(sceneAt(20)));
  });

  it("does not depend on element insertion order", () => {
    // Element maps are rebuilt each tick; iteration order is not a contract.
    const forward = sceneAt(20);
    const reversed = {
      root: "stage",
      elements: Object.fromEntries(Object.entries(forward.elements).reverse()),
    };
    expect(snapPageStructureKey(reversed)).toBe(snapPageStructureKey(forward));
  });

  it("tolerates a spec with no elements or an untyped element", () => {
    expect(() => snapPageStructureKey({})).not.toThrow();
    expect(snapPageStructureKey({ root: "a", elements: { a: { props: {} } } })).toContain("a:");
  });
});
