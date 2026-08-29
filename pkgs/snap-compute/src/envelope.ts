import {
  assertEnvelopeMatchesHeader,
  bytecodeHash,
  decodeBytecode,
  type ComputeEnvelopeFacts,
  type SnapBytecodeModule,
} from "./bytecode";

/**
 * The `compute` field of a snap response, as far as loading is concerned.
 * Typed structurally so this package stays independent of `@farcaster/snap`.
 */
export interface ComputeEnvelope extends ComputeEnvelopeFacts {
  bytecode: string;
}

export interface LoadedComputeModule {
  module: SnapBytecodeModule;
  /** Raw decoded bytes, as hashed for content addressing. */
  bytes: Uint8Array;
  /** SHA-256 over the full byte sequence including the header (§3.4). */
  bytecodeHash: Uint8Array;
}

export function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "=",
  );

  if (typeof atob === "function") {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  // Node without a global atob.
  return new Uint8Array(Buffer.from(padded, "base64"));
}

/**
 * Decode, validate, and content-address a snap's compute program.
 *
 * This is the single place a host turns an envelope into something runnable, so
 * the §3.4 rule that the bytecode header wins over the response envelope is
 * enforced once rather than at each call site. Throws if the bytecode is
 * invalid or disagrees with the envelope that shipped it.
 */
export function loadComputeModule(envelope: ComputeEnvelope): LoadedComputeModule {
  const bytes = decodeBase64Url(envelope.bytecode);
  const module = decodeBytecode(bytes);
  assertEnvelopeMatchesHeader(module, envelope);
  return { module, bytes, bytecodeHash: bytecodeHash(bytes) };
}
