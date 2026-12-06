import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, hexToBytes, keccak256, parseAbi, type Address, type Hex, type TransactionReceipt } from "viem";
import { pqGateAbi } from "../abis";
import type { GateRole } from "../deployments";
import { deployArtifact } from "./artifacts";
import type { Actor, Desk } from "./context";
import { secret, type SeedName } from "./env";

const ML_DSA_44_SET = 0;
/** Fixed gas for forced submissions: ~2.7M fast-path verify plus the account call (measured ~3.4M in total). */
export const GATE_SUBMIT_GAS = 4_500_000n;

const keyFactoryAbi = parseAbi([
  "function registerA(uint8 set, bytes publicKey)",
  "function registerT(uint8 set, bytes publicKey)",
  "function isRegistered(uint8 set, bytes32 pkHash) view returns (bool)",
]);

export interface MldsaKey {
  publicKey: Hex;
  secretKey: Uint8Array;
}

const SEEDS: Record<GateRole, SeedName> = {
  sentinel: "SENTINEL_MLDSA_SEED",
  owner: "OWNER_MLDSA_SEED",
  recovery: "RECOVERY_MLDSA_SEED",
};

/** ML-DSA-44 key from a 32-byte seed (FIPS 204 deterministic key generation). */
export function keyFromSeed(seed: Hex): MldsaKey {
  const { publicKey, secretKey } = ml_dsa44.keygen(hexToBytes(seed));
  return { publicKey: bytesToHex(publicKey), secretKey };
}

/** The ML-DSA-44 key of one PQGate, from its seed in the desk's env file. */
export const gateKey = (role: GateRole): MldsaKey => keyFromSeed(secret(SEEDS[role]));

/** Deploys the ML-DSA-44 verifier and the key factory it reads precomputed keys from. */
export async function deployMldsaVerifier(desk: Desk) {
  const factory = await deployArtifact(desk, "MLDSAKeyFactory", []);
  const verifier = await deployArtifact(desk, "MLDSAVerifier", [factory.address]);
  return { factory: factory.address, verifier: verifier.address, txs: { mldsaFactory: factory.hash, mldsaVerifier: verifier.hash } };
}

/** Registers the key's precomputed data so each verification takes the fast path (~2.7M gas instead of ~5.9M). */
export async function registerMldsaKey(desk: Desk, factory: Address, key: MldsaKey) {
  const register = async (functionName: "registerA" | "registerT", gas: bigint) => {
    const hash = await desk.funder.wallet.writeContract({
      address: factory,
      abi: keyFactoryAbi,
      functionName,
      args: [ML_DSA_44_SET, key.publicKey],
      gas,
      account: desk.funder.account,
      chain: desk.chain,
    });
    await mustSucceed(desk, hash, functionName);
    return hash;
  };
  const registerA = await register("registerA", 6_200_000n); // measured 5.53M
  const registerT = await register("registerT", 2_600_000n); // measured 2.28M
  const registered = await desk.client.readContract({
    address: factory,
    abi: keyFactoryAbi,
    functionName: "isRegistered",
    args: [ML_DSA_44_SET, keccak256(key.publicKey)],
  });
  if (!registered) throw new Error("ML-DSA key registration did not take");
  return { mldsaRegisterA: registerA, mldsaRegisterT: registerT };
}

export async function deployGate(desk: Desk, account: Address, verifier: Address, key: MldsaKey, selectors: Hex[]) {
  return deployArtifact(desk, "PQGate", [account, verifier, key.publicKey, selectors]);
}

async function mustSucceed(desk: Desk, hash: Hex, label: string): Promise<TransactionReceipt> {
  const receipt = await desk.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${label} ${hash} reverted`);
  return receipt;
}

/** ML-DSA-44 signature over the gate's digest for `call` at its current nonce. */
export async function signForGate(desk: Desk, gate: Address, call: Hex, key: MldsaKey): Promise<Hex> {
  const digest = await desk.client.readContract({ address: gate, abi: pqGateAbi, functionName: "digest", args: [call] });
  return bytesToHex(ml_dsa44.sign(hexToBytes(digest), key.secretKey));
}

export interface GateSubmission {
  hash: Hex;
  receipt: TransactionReceipt;
}

/**
 * Relays `call` through the gate. `force` skips simulation and sends with a fixed gas limit so a
 * transaction the chain will reject still lands on-chain as a visible revert (used by the attack demos).
 */
export async function submitViaGate(
  desk: Desk,
  gate: Address,
  call: Hex,
  signature: Hex,
  relayer: Actor = desk.relayer,
  force = false,
): Promise<GateSubmission> {
  const base = { address: gate, abi: pqGateAbi, functionName: "submit", args: [call, signature] } as const;
  const hash = force
    ? await relayer.wallet.writeContract({ ...base, gas: GATE_SUBMIT_GAS, account: relayer.account, chain: desk.chain })
    : await relayer.wallet.writeContract(
        (await desk.client.simulateContract({ ...base, account: relayer.account })).request,
      );
  const receipt = await desk.client.waitForTransactionReceipt({ hash });
  return { hash, receipt };
}
