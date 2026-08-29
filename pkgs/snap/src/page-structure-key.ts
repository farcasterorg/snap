/**
 * Identity of a rendered *page*, as opposed to a frame of one.
 *
 * A renderer remounts its tree when the page changes, so that component-local
 * state — an uncontrolled field, a running animation — does not carry over from
 * whatever was on screen before. The obvious trigger is "the spec object
 * changed", and for a request/response snap that is right: each response is a
 * new page.
 *
 * A continuous session breaks that assumption. Its retained scene is serialized
 * afresh on every tick, so the spec's identity changes sixty times a second
 * while the page stays the same. Remounting on it destroys whatever element is
 * mid-gesture between one frame and the next, which is invisible in a static
 * screenshot and fatal to anything the user is dragging.
 *
 * Structure is the honest signal. A tick patches props, leaving the root and
 * the element set alone; a new page almost always brings different elements.
 */
export function snapPageStructureKey(spec: {
  root?: unknown;
  elements?: Record<string, unknown>;
}): string {
  const elements = spec.elements ?? {};
  return `${String(spec.root)}|${Object.keys(elements)
    .sort()
    .map((id) => {
      const type = (elements[id] as { type?: unknown } | undefined)?.type;
      return `${id}:${type === undefined ? "" : String(type)}`;
    })
    .join(",")}`;
}
