import { describe, it, expect } from "vitest";
import { createHash, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import {
  approvalDigest,
  bundleDigest,
  bundlePreimage,
  ROOT_PREFIX,
  SignatureError,
  sessionKey,
  sharedStateKey,
  signApproval,
  signBundle,
  userStateKey,
  verifyBundleSignature,
  type Signer,
  type Verifier,
} from "../signing.js";
import { toHex } from "../crypto/sha256.js";
import type {
  SnapCapabilityApproval,
  SnapExecutionBundle,
} from "../types.js";

// A real Ed25519 keypair, so signatures are genuinely verified rather than
// mocked. The package itself stays dependency-free; node:crypto is a test dep.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = new Uint8Array(
  publicKey.export({ format: "der", type: "spki" }).subarray(-32),
);

const signer: Signer = (digest) =>
  new Uint8Array(nodeSign(null, digest, privateKey));

/** DER prefix that turns 32 raw Ed25519 bytes into an SPKI public key. */
const SPKI_ED25519_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const verifier: Verifier = (digest, signature, key) => {
  if (key.length !== 32) return false;
  const spki = new Uint8Array(SPKI_ED25519_PREFIX.length + key.length);
  spki.set(SPKI_ED25519_PREFIX);
  spki.set(key, SPKI_ED25519_PREFIX.length);
  try {
    return nodeVerify(
      null,
      digest,
      { key: Buffer.from(spki), format: "der", type: "spki" },
      signature,
    );
  } catch {
    return false;
  }
};

const SNAP_CAST_HASH = new Uint8Array(20).fill(3);
const FID = 1234n;

function approval(
  capabilities: SnapCapabilityApproval["capabilities"] = ["user_state", "cast"],
): SnapCapabilityApproval {
  return {
    snapCastHash: SNAP_CAST_HASH,
    fid: FID,
    capabilities,
    signature: new Uint8Array(64),
  };
}

function finiteBundle(
  overrides: Partial<SnapExecutionBundle> = {},
): SnapExecutionBundle {
  return {
    snapCastHash: SNAP_CAST_HASH,
    fid: FID,
    timestamp: 12345,
    nonce: new Uint8Array(32).fill(2),
    approval: approval(),
    action: "post",
    inputs: new Map([["choice", new TextEncoder().encode("red")]]),
    buttonIndex: 1,
    userStateWrites: [{ key: "visits", value: new TextEncoder().encode("3") }],
    sharedStateWrites: [],
    embeddedMessages: [],
    signer: new Uint8Array(0),
    signature: new Uint8Array(0),
    ...overrides,
  };
}

function continuousBundle(
  overrides: Partial<SnapExecutionBundle> = {},
): SnapExecutionBundle {
  return {
    snapCastHash: SNAP_CAST_HASH,
    fid: FID,
    timestamp: 12345,
    nonce: new Uint8Array(32).fill(2),
    approval: approval(),
    userStateWrites: [],
    sharedStateWrites: [],
    embeddedMessages: [],
    signer: new Uint8Array(0),
    signature: new Uint8Array(0),
    sessionId: new Uint8Array(32).fill(7),
    tickStart: 0,
    tickEnd: 299,
    tickRate: 60,
    baseBlock: 1000n,
    baseStateRoot: new Uint8Array(32).fill(1),
    initialSessionRoot: new Uint8Array(32).fill(4),
    finalSessionRoot: new Uint8Array(32).fill(5),
    inputEvents: [{ tick: 5, type: "jump", value: Uint8Array.of(1) }],
    bytecodeHash: new Uint8Array(32).fill(6),
    ...overrides,
  };
}

describe("canonical preimage (§6.6)", () => {
  it("is stable for identical bundles", () => {
    expect(toHex(bundleDigest(finiteBundle()))).toBe(
      toHex(bundleDigest(finiteBundle())),
    );
  });

  it("excludes signer and signature so signing is well-defined", () => {
    const unsigned = finiteBundle();
    const signed = {
      ...unsigned,
      signer: rawPublicKey,
      signature: new Uint8Array(64).fill(9),
    };
    expect(toHex(bundleDigest(unsigned))).toBe(toHex(bundleDigest(signed)));
  });

  it("covers the nonce", () => {
    const a = finiteBundle();
    const b = finiteBundle({ nonce: new Uint8Array(32).fill(99) });
    expect(toHex(bundleDigest(a))).not.toBe(toHex(bundleDigest(b)));
  });

  it("covers state writes and embedded messages", () => {
    const base = finiteBundle();
    expect(
      toHex(bundleDigest({ ...base, userStateWrites: [] })),
    ).not.toBe(toHex(bundleDigest(base)));
    expect(
      toHex(bundleDigest({ ...base, embeddedMessages: [Uint8Array.of(1)] })),
    ).not.toBe(toHex(bundleDigest(base)));
  });

  it("covers every continuous field", () => {
    const base = continuousBundle();
    const variants: Array<Partial<SnapExecutionBundle>> = [
      { sessionId: new Uint8Array(32).fill(8) },
      { tickStart: 1 },
      { tickEnd: 300 },
      { tickRate: 30 },
      { baseBlock: 1001n },
      { baseStateRoot: new Uint8Array(32).fill(2) },
      { initialSessionRoot: new Uint8Array(32).fill(9) },
      { finalSessionRoot: new Uint8Array(32).fill(9) },
      { inputEvents: [] },
      { bytecodeHash: new Uint8Array(32).fill(9) },
    ];
    for (const variant of variants) {
      expect(
        toHex(bundleDigest({ ...base, ...variant })),
        `changing ${Object.keys(variant)[0]} must change the digest`,
      ).not.toBe(toHex(bundleDigest(base)));
    }
  });

  it("separates finite from continuous bundles", () => {
    // Both carry the same identity fields; the discriminator keeps their
    // preimages apart regardless.
    const a = bundlePreimage(finiteBundle());
    const b = bundlePreimage(continuousBundle());
    expect(toHex(a)).not.toBe(toHex(b));
  });

  it("length-prefixes so adjacent fields cannot be confused", () => {
    // Without length prefixes, ("ab", "c") and ("a", "bc") would encode alike.
    const a = finiteBundle({
      userStateWrites: [{ key: "ab", value: new TextEncoder().encode("c") }],
    });
    const b = finiteBundle({
      userStateWrites: [{ key: "a", value: new TextEncoder().encode("bc") }],
    });
    expect(toHex(bundleDigest(a))).not.toBe(toHex(bundleDigest(b)));
  });

  it("orders finite inputs canonically", () => {
    const forward = finiteBundle({
      inputs: new Map([
        ["a", Uint8Array.of(1)],
        ["b", Uint8Array.of(2)],
      ]),
    });
    const reverse = finiteBundle({
      inputs: new Map([
        ["b", Uint8Array.of(2)],
        ["a", Uint8Array.of(1)],
      ]),
    });
    expect(toHex(bundleDigest(forward))).toBe(toHex(bundleDigest(reverse)));
  });

  it("refuses to build a preimage for a malformed bundle", () => {
    expect(() =>
      bundlePreimage({ ...continuousBundle(), action: "post" }),
    ).toThrow(/must not set "action"/);
  });
});

describe("capability approval", () => {
  it("is independent of capability ordering", () => {
    const a = approvalDigest(approval(["cast", "user_state"]));
    const b = approvalDigest(approval(["user_state", "cast"]));
    expect(toHex(a)).toBe(toHex(b));
  });

  it("changes when the granted set changes", () => {
    const a = approvalDigest(approval(["cast"]));
    const b = approvalDigest(approval(["cast", "user_state"]));
    expect(toHex(a)).not.toBe(toHex(b));
  });

  it("binds to a specific snap instance and FID", () => {
    const a = approvalDigest(approval());
    const b = approvalDigest({ ...approval(), fid: 9999n });
    const c = approvalDigest({
      ...approval(),
      snapCastHash: new Uint8Array(20).fill(9),
    });
    expect(toHex(a)).not.toBe(toHex(b));
    expect(toHex(a)).not.toBe(toHex(c));
  });
});

describe("signing and verification", () => {
  it("round-trips a finite bundle", async () => {
    const signedApproval = await signApproval(approval(), signer);
    const bundle = await signBundle(
      finiteBundle({ approval: signedApproval }),
      signer,
      rawPublicKey,
    );
    await expect(verifyBundleSignature(bundle, verifier)).resolves.toBeUndefined();
  });

  it("round-trips a continuous bundle", async () => {
    const signedApproval = await signApproval(approval(), signer);
    const bundle = await signBundle(
      continuousBundle({ approval: signedApproval }),
      signer,
      rawPublicKey,
    );
    await expect(verifyBundleSignature(bundle, verifier)).resolves.toBeUndefined();
  });

  it("rejects a bundle whose outputs were altered after signing", async () => {
    const signedApproval = await signApproval(approval(), signer);
    const bundle = await signBundle(
      finiteBundle({ approval: signedApproval }),
      signer,
      rawPublicKey,
    );

    // An attacker appends a state write the user never authorized.
    const tampered = {
      ...bundle,
      userStateWrites: [
        ...bundle.userStateWrites,
        { key: "injected", value: new TextEncoder().encode("1") },
      ],
    };
    await expect(verifyBundleSignature(tampered, verifier)).rejects.toThrow(
      SignatureError,
    );
  });

  it("rejects a replayed nonce substitution", async () => {
    const signedApproval = await signApproval(approval(), signer);
    const bundle = await signBundle(
      finiteBundle({ approval: signedApproval }),
      signer,
      rawPublicKey,
    );
    const replayed = { ...bundle, nonce: new Uint8Array(32).fill(77) };
    await expect(verifyBundleSignature(replayed, verifier)).rejects.toThrow(
      /signature does not verify/,
    );
  });

  it("rejects an approval for a different snap instance", async () => {
    const foreign = await signApproval(
      { ...approval(), snapCastHash: new Uint8Array(20).fill(9) },
      signer,
    );
    const bundle = await signBundle(
      finiteBundle({ approval: foreign }),
      signer,
      rawPublicKey,
    );
    await expect(verifyBundleSignature(bundle, verifier)).rejects.toThrow(
      /different snap instance/,
    );
  });

  it("rejects an unsigned approval", async () => {
    const bundle = await signBundle(finiteBundle(), signer, rawPublicKey);
    // The approval carries a zero signature.
    await expect(verifyBundleSignature(bundle, verifier)).rejects.toThrow(
      /approval signature does not verify/,
    );
  });

  it("rejects a signature from the wrong key", async () => {
    const other = generateKeyPairSync("ed25519");
    const otherRaw = new Uint8Array(
      other.publicKey.export({ format: "der", type: "spki" }).subarray(-32),
    );
    const signedApproval = await signApproval(approval(), signer);
    const bundle = await signBundle(
      finiteBundle({ approval: signedApproval }),
      signer,
      otherRaw,
    );
    await expect(verifyBundleSignature(bundle, verifier)).rejects.toThrow(
      SignatureError,
    );
  });
});

describe("storage keys (§4.2, §4.6, §6.5)", () => {
  it("lays out the user state key as [56][cast:20][fid:8][key_hash:8]", () => {
    const key = userStateKey(SNAP_CAST_HASH, FID, "visits");
    expect(key.length).toBe(1 + 20 + 8 + 8);
    expect(key[0]).toBe(ROOT_PREFIX.snapUserState);
    expect(key[0]).toBe(56);
    // Big-endian FID immediately after the cast hash.
    expect(toHex(key.slice(21, 29))).toBe("00000000000004d2");
  });

  it("lays out the shared state key as [55][cast:20][key_hash:8][fid:8]", () => {
    const key = sharedStateKey(SNAP_CAST_HASH, "vote", FID);
    expect(key.length).toBe(1 + 20 + 8 + 8);
    expect(key[0]).toBe(55);
    // Shared state puts the key hash before the FID, so one key's contributors
    // are contiguous in the trie.
    expect(toHex(key.slice(29, 37))).toBe("00000000000004d2");
  });

  it("lays out the session key as [57][cast:20][fid:8][session:32]", () => {
    const key = sessionKey(SNAP_CAST_HASH, FID, new Uint8Array(32).fill(7));
    expect(key.length).toBe(1 + 20 + 8 + 32);
    expect(key[0]).toBe(57);
  });

  it("derives key hashes from SHA-256", () => {
    const expected = createHash("sha256").update("visits").digest("hex").slice(0, 16);
    const key = userStateKey(SNAP_CAST_HASH, FID, "visits");
    expect(toHex(key.slice(29))).toBe(expected);
  });

  it("gives different keys to different snaps and users", () => {
    const a = userStateKey(SNAP_CAST_HASH, FID, "k");
    const b = userStateKey(SNAP_CAST_HASH, 9999n, "k");
    const c = userStateKey(new Uint8Array(20).fill(9), FID, "k");
    expect(toHex(a)).not.toBe(toHex(b));
    expect(toHex(a)).not.toBe(toHex(c));
  });
});
