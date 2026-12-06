#!/usr/bin/env node
// ML-DSA-44 (FIPS 204, pure, empty context) helper for forge `vm.ffi` and for reuse.
//   node script/mldsa-sign.mjs pubkey <seedHex32>               -> 0x public key (1312 bytes)
//   node script/mldsa-sign.mjs sign   <seedHex32> <messageHex>  -> 0x signature (2420 bytes)
// Signing is deterministic (no extra entropy), so a seed and message always give the same bytes.
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";

function hexToBytes(hex, name) {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || /[^0-9a-fA-F]/.test(h)) throw new Error(`${name}: not hex`);
  return Uint8Array.from(Buffer.from(h, "hex"));
}

const toHex = (bytes) => "0x" + Buffer.from(bytes).toString("hex");

export function keygen(seed) {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  return ml_dsa44.keygen(seed);
}

export function sign(seed, message) {
  return ml_dsa44.sign(message, keygen(seed).secretKey, { extraEntropy: false });
}

function main(argv) {
  const [cmd, seedHex, msgHex] = argv;
  if (cmd === "pubkey" && seedHex) return toHex(keygen(hexToBytes(seedHex, "seed")).publicKey);
  if (cmd === "sign" && seedHex && msgHex !== undefined) {
    return toHex(sign(hexToBytes(seedHex, "seed"), hexToBytes(msgHex, "message")));
  }
  throw new Error("usage: mldsa-sign.mjs pubkey <seedHex32> | sign <seedHex32> <messageHex>");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
