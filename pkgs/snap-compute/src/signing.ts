import { sha256, toHex } from "./crypto/sha256";
import {
  assertBundleShape,
  isContinuousBundle,
  type SnapCapability,
  type SnapCapabilityApproval,
  type SnapExecutionBundle,
  type SnapStateWrite,
} from "./types";

/**
 * Bundle signing (FIP §6.6, §8.1).
 *
 * §6.6 says the outer signature "signs all fields above including nonce" and
 * that the approval signature covers `(snap_cast_hash, fid, capabilities)`, but
 * it does not say *how* those fields become bytes. Protobuf serialization is
 * not canonical — field ordering, default-value omission, and varint padding
 * all vary between implementations — so signing the wire encoding would mean a
 * signature that verifies against one encoder and fails against another.
 *
 * This module defines an explicit preimage: fields in field-number order, each
 * length-prefixed, with no optional-field elision. It is a choice the spec
 * should make rather than leave to implementations, and it is flagged as such.
 *
 * No key material lives here. Signing and verification are injected, so a
 * client can use a hardware signer and a node can use whatever Ed25519
 * implementation it already trusts.
 */

export const DOMAIN_BUNDLE = "farcaster.snap.compute.bundle.v1";
export const DOMAIN_APPROVAL = "farcaster.snap.compute.approval.v1";

/** Signs a 32-byte digest, returning a 64-byte Ed25519 signature. */
export type Signer = (digest: Uint8Array) => Uint8Array | Promise<Uint8Array>;

/** Verifies a signature over a digest for a given public key. */
export type Verifier = (
  digest: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
) => boolean | Promise<boolean>;

class Sink {
  private chunks: Uint8Array[] = [];
  private len = 0;

  u8(v: number) {
    this.chunks.push(Uint8Array.of(v & 0xff));
    this.len += 1;
  }

  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.chunks.push(b);
    this.len += 4;
  }

  u64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
    this.chunks.push(b);
    this.len += 8;
  }

  /** Length-prefixed bytes: the prefix is what makes the encoding unambiguous. */
  bytes(data: Uint8Array | undefined) {
    const value = data ?? new Uint8Array(0);
    this.u32(value.length);
    this.chunks.push(value);
    this.len += value.length;
  }

  text(value: string | undefined) {
    this.bytes(new TextEncoder().encode(value ?? ""));
  }

  build(): Uint8Array {
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

function writeStateWrites(sink: Sink, writes: readonly SnapStateWrite[]): void {
  sink.u32(writes.length);
  for (const write of writes) {
    sink.text(write.key);
    sink.bytes(write.value);
  }
}

/**
 * Capabilities are sorted before signing so the approval is independent of the
 * order the client happened to list them in. A user approving "cast and react"
 * means the same thing either way, and an order-sensitive preimage would let a
 * reordered copy of the same grant fail verification.
 */
function sortedCapabilities(capabilities: readonly SnapCapability[]): string[] {
  return [...capabilities].sort();
}

/**
 * Canonical preimage for a capability approval: the user signs
 * `(snap_cast_hash, fid, capabilities)` (§6.6).
 */
export function approvalPreimage(approval: SnapCapabilityApproval): Uint8Array {
  const sink = new Sink();
  sink.text(DOMAIN_APPROVAL);
  sink.bytes(approval.snapCastHash);
  sink.u64(approval.fid);
  const capabilities = sortedCapabilities(approval.capabilities);
  sink.u32(capabilities.length);
  for (const capability of capabilities) sink.text(capability);
  return sink.build();
}

export function approvalDigest(approval: SnapCapabilityApproval): Uint8Array {
  return sha256(approvalPreimage(approval));
}

/**
 * Canonical preimage for a bundle: every field except `signer` and `signature`,
 * in field-number order.
 *
 * The approval is included by its digest rather than inline, so that changing
 * the approval invalidates the bundle signature without the two encodings
 * having to be nested.
 */
export function bundlePreimage(bundle: SnapExecutionBundle): Uint8Array {
  assertBundleShape(bundle);

  const sink = new Sink();
  sink.text(DOMAIN_BUNDLE);

  // Fields 1-5
  sink.bytes(bundle.snapCastHash);
  sink.u64(bundle.fid);
  sink.u32(bundle.timestamp);
  sink.bytes(bundle.nonce);
  sink.bytes(approvalDigest(bundle.approval));

  // A discriminator, so a finite and a continuous bundle can never share a
  // preimage even if every common field matched.
  const continuous = isContinuousBundle(bundle);
  sink.u8(continuous ? 1 : 0);

  // Fields 6-8, finite only
  if (!continuous) {
    sink.text(bundle.action);
    const inputs = Array.from(bundle.inputs?.entries() ?? []).sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
    );
    sink.u32(inputs.length);
    for (const [key, value] of inputs) {
      sink.text(key);
      sink.bytes(value);
    }
    sink.u32(bundle.buttonIndex ?? 0);
  }

  // Fields 9-11
  writeStateWrites(sink, bundle.userStateWrites);
  writeStateWrites(sink, bundle.sharedStateWrites);
  sink.u32(bundle.embeddedMessages.length);
  for (const message of bundle.embeddedMessages) sink.bytes(message);

  // Fields 14-23, continuous only
  if (continuous) {
    sink.bytes(bundle.sessionId);
    sink.u64(BigInt(bundle.tickStart!));
    sink.u64(BigInt(bundle.tickEnd!));
    sink.u32(bundle.tickRate!);
    sink.u64(bundle.baseBlock!);
    sink.bytes(bundle.baseStateRoot);
    sink.bytes(bundle.initialSessionRoot);
    sink.bytes(bundle.finalSessionRoot);

    const events = bundle.inputEvents ?? [];
    sink.u32(events.length);
    for (const event of events) {
      sink.u64(BigInt(event.tick));
      sink.text(event.type);
      sink.bytes(event.value);
    }

    sink.bytes(bundle.bytecodeHash);
  }

  return sink.build();
}

export function bundleDigest(bundle: SnapExecutionBundle): Uint8Array {
  return sha256(bundlePreimage(bundle));
}

/** Sign a bundle, returning a copy with `signer` and `signature` populated. */
export async function signBundle(
  bundle: SnapExecutionBundle,
  signer: Signer,
  publicKey: Uint8Array,
): Promise<SnapExecutionBundle> {
  const signature = await signer(bundleDigest(bundle));
  return { ...bundle, signer: publicKey, signature };
}

/** Sign a capability approval, returning a copy with `signature` populated. */
export async function signApproval(
  approval: SnapCapabilityApproval,
  signer: Signer,
): Promise<SnapCapabilityApproval> {
  const signature = await signer(approvalDigest(approval));
  return { ...approval, signature };
}

export class SignatureError extends Error {}

/**
 * Verify a bundle's outer signature and its capability approval (§6.6 steps
 * 2 and 4).
 *
 * Step 3 — that `signer` is an *active registered* signer for `fid` — is not
 * checked here: it needs the protocol's signer registry, which this package has
 * no access to. A node must perform it separately; a valid signature from a
 * revoked key is still a rejected bundle.
 */
export async function verifyBundleSignature(
  bundle: SnapExecutionBundle,
  verify: Verifier,
): Promise<void> {
  const ok = await verify(bundleDigest(bundle), bundle.signature, bundle.signer);
  if (!ok) throw new SignatureError("Bundle signature does not verify");

  if (toHex(bundle.approval.snapCastHash) !== toHex(bundle.snapCastHash)) {
    throw new SignatureError("Approval is for a different snap instance");
  }
  if (bundle.approval.fid !== bundle.fid) {
    throw new SignatureError("Approval is for a different FID");
  }

  const approvalOk = await verify(
    approvalDigest(bundle.approval),
    bundle.approval.signature,
    bundle.signer,
  );
  if (!approvalOk) {
    throw new SignatureError("Capability approval signature does not verify");
  }
}

// ─── Storage keys (§4.2, §4.6, §6.5) ───────────────────

/**
 * Hyper trie key prefixes, from §11.
 */
export const ROOT_PREFIX = {
  snapSharedState: 55,
  snapUserState: 56,
  snapSession: 57,
} as const;

/** First 8 bytes of SHA-256, as used for key hashing in the storage layouts. */
function keyHash(key: string): Uint8Array {
  return sha256(new TextEncoder().encode(key)).slice(0, 8);
}

function fidBytes(fid: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt.asUintN(64, fid), false);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

/** `[56][snap_cast_hash:20][fid:8][key_hash:8]` (§4.2). */
export function userStateKey(
  snapCastHash: Uint8Array,
  fid: bigint,
  key: string,
): Uint8Array {
  return concat([
    Uint8Array.of(ROOT_PREFIX.snapUserState),
    snapCastHash,
    fidBytes(fid),
    keyHash(key),
  ]);
}

/** `[55][snap_cast_hash:20][key_hash:8][fid:8]` (§4.6). */
export function sharedStateKey(
  snapCastHash: Uint8Array,
  key: string,
  fid: bigint,
): Uint8Array {
  return concat([
    Uint8Array.of(ROOT_PREFIX.snapSharedState),
    snapCastHash,
    keyHash(key),
    fidBytes(fid),
  ]);
}

/** `[57][snap_cast_hash:20][fid:8][session_id:32]` (§6.5). */
export function sessionKey(
  snapCastHash: Uint8Array,
  fid: bigint,
  sessionId: Uint8Array,
): Uint8Array {
  return concat([
    Uint8Array.of(ROOT_PREFIX.snapSession),
    snapCastHash,
    fidBytes(fid),
    sessionId,
  ]);
}
