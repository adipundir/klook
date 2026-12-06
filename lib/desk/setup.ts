import { encodeAbiParameters, formatEther, keccak256, parseAbiParameters, parseEther, parseUnits, toHex, type Address } from "viem";
import { mockErc20Abi } from "../abis";
import type { Deployment, GateRole, PqGates, TokenInfo } from "../deployments";
import { deployArtifact } from "./artifacts";
import {
  GATE_ENTRYPOINTS,
  TRADER_ROLE,
  TRADER_ROLE_NAME,
  addOwnerGateAsBroadcaster,
  assertDeskReady,
  assertPostQuantumRoles,
  guardActions,
  handOwnershipToGates,
  mintAccount,
  nextMintIndex,
  predictAccount,
  roleActions,
  submitGovernedApprove,
  submitGuardBatch,
  submitRoleBatch,
} from "./bloxchain";
import { archiveDesk, loadState, saveState, writeDeployment, type Desk, type SetupState } from "./context";
import { operationOf, selectorOf } from "./functions";
import { deployGate, deployMldsaVerifier, gateKey, registerMldsaKey } from "./pq";
import { POOL_FEE, createPool, mintTokens } from "./uniswap";

/** Policy the desk starts with (USD, 8 decimals on-chain). */
export const DEFAULT_LIMITS = {
  routineCapUsd: 25n * 10n ** 8n,
  largeCapUsd: 500n * 10n ** 8n,
  dailyCapUsd: 100n * 10n ** 8n,
  maxSlippageBps: 100,
  maxOracleAge: 3600,
};

const GATE_ROLES: GateRole[] = ["sentinel", "owner", "recovery"];

type Log = (line: string) => void;

async function step<T>(state: SetupState, desk: Desk, name: string, log: Log, run: () => Promise<T>): Promise<T | undefined> {
  if (state.steps[name]) {
    log(`✓ ${name} (already done)`);
    return undefined;
  }
  log(`… ${name}`);
  const result = await run();
  state.steps[name] = true;
  saveState(desk.network, state);
  log(`✓ ${name}`);
  return result;
}

async function fundActors(desk: Desk, log: Log): Promise<void> {
  if (desk.network.name === "base-sepolia-fork") {
    for (const actor of [desk.funder, desk.agent, desk.relayer]) {
      await desk.client.request({ method: "anvil_setBalance" as never, params: [actor.address, toHex(parseEther("10"))] as never });
    }
    log("  fork: set 10 ETH on every actor");
    return;
  }
  // The relayer is topped up from the funder before each gate submission.
  log(`  funder ${desk.funder.address} has ${formatEther(await desk.client.getBalance({ address: desk.funder.address }))} ETH`);
}

/** TradeGuard pulls swap inputs from the account; the allowance is a governed `approve` the funder signs during setup. */
async function governedApprove(desk: Desk, account: Address, gates: PqGates, token: TokenInfo, spender: Address, amount: bigint) {
  const hash = await submitGovernedApprove(desk, account, gates, token.address, {
    selector: selectorOf("approve"),
    operationType: operationOf("approve"),
    params: encodeAbiParameters(parseAbiParameters("address, uint256"), [spender, amount]),
  });
  const allowance = await desk.client.readContract({
    address: token.address,
    abi: mockErc20Abi,
    functionName: "allowance",
    args: [account, spender],
  });
  if (allowance !== amount) throw new Error(`approve ${token.symbol}: allowance is ${allowance}, expected ${amount}`);
  return hash;
}

/** Steps whose results any desk on the network can share: the tokens and pool, the verifier and the registered keys. */
const SHARED_STEPS = [
  "deploy tokens",
  "create Uniswap v3 pool at the Chainlink price",
  "deploy ML-DSA-44 verifier",
  "register the sentinel ML-DSA-44 key (fast path)",
  "register the owner ML-DSA-44 key (fast path)",
];
const SHARED_TXS = [
  "deployUsd",
  "deployEth",
  "createPool",
  "mintEthForPool",
  "mintUsdForPool",
  "addLiquidity",
  "mldsaFactory",
  "mldsaVerifier",
  "sentinelRegisterA",
  "sentinelRegisterT",
  "ownerRegisterA",
  "ownerRegisterT",
];

/**
 * Archives the current desk so the next `setup` builds a new one. A desk's configuration is frozen once its owner is a
 * PQGate, so new functions or limits mean a new desk; it reuses the tokens, the pool, the verifier and the registered
 * keys, and deploys only what is bound to the new account.
 */
export function startNewDesk(desk: Desk, log: Log): void {
  const archived = archiveDesk(desk.network);
  if (!archived) {
    log("no desk to archive; setup starts from scratch");
    return;
  }
  const { state } = archived;
  const next: SetupState = { txs: {}, steps: {}, tokens: state.tokens, pool: state.pool, mldsa: state.mldsa };
  for (const name of SHARED_STEPS) if (state.steps[name]) next.steps[name] = true;
  for (const key of SHARED_TXS) if (state.txs[key]) next.txs[key] = state.txs[key];
  saveState(desk.network, next);
  log(`archived desk ${archived.account}; the new desk reuses its tokens, pool and ML-DSA-44 verifier`);
}

/**
 * Idempotent: every step is recorded in .desk/state-<network>-v2.json and skipped on re-run.
 * Ends with every protected role on a PQGate (owner, recovery, broadcasters) and writes deployments/<network>.json.
 */
export async function setup(desk: Desk, log: Log): Promise<Deployment> {
  let state = loadState(desk.network);
  // A restarted fork (or a reset chain) drops everything the state file remembers: start over.
  if (state.tokens && !(await desk.client.getCode({ address: state.tokens.usd.address }))) {
    log("recorded contracts are not on this chain (fresh fork?): starting setup over");
    state = { txs: {}, steps: {} };
  }
  const need = <T>(value: T | null | undefined, what: string): T => {
    if (value === undefined || value === null) {
      throw new Error(`setup state is missing ${what}; delete .desk/state-${desk.network.name}-v2.json to restart`);
    }
    return value;
  };

  await step(state, desk, "fund actors", log, () => fundActors(desk, log));

  await step(state, desk, "deploy tokens", log, async () => {
    const usd = await deployArtifact(desk, "MockERC20", ["klook USD", "kUSDC", 6]);
    const eth = await deployArtifact(desk, "MockERC20", ["klook ETH", "kWETH", 18]);
    state.tokens = {
      usd: { symbol: "kUSDC", address: usd.address, decimals: 6, feed: null },
      eth: { symbol: "kWETH", address: eth.address, decimals: 18, feed: desk.network.chainlinkEthUsd },
    };
    state.txs.deployUsd = usd.hash;
    state.txs.deployEth = eth.hash;
  });
  const tokens = need(state.tokens, "tokens");

  await step(state, desk, "create Uniswap v3 pool at the Chainlink price", log, async () => {
    const { pool, txs } = await createPool(desk, tokens.eth, tokens.usd);
    state.pool = { address: pool, fee: POOL_FEE };
    Object.assign(state.txs, txs);
  });

  const keys = { sentinel: gateKey("sentinel"), owner: gateKey("owner"), recovery: gateKey("recovery") };
  await step(state, desk, "deploy ML-DSA-44 verifier", log, async () => {
    const deployed = await deployMldsaVerifier(desk);
    state.mldsa = {
      verifier: deployed.verifier,
      keyFactory: deployed.factory,
      keys: {
        sentinel: keccak256(keys.sentinel.publicKey),
        owner: keccak256(keys.owner.publicKey),
        recovery: keccak256(keys.recovery.publicKey),
      },
    };
    Object.assign(state.txs, deployed.txs);
  });
  const mldsa = need(state.mldsa, "mldsa");
  // The recovery key is cold and rarely used: it verifies on the slow path rather than paying for registration.
  for (const role of ["sentinel", "owner"] as const) {
    await step(state, desk, `register the ${role} ML-DSA-44 key (fast path)`, log, async () => {
      const { mldsaRegisterA, mldsaRegisterT } = await registerMldsaKey(desk, mldsa.keyFactory, keys[role]);
      state.txs[`${role}RegisterA`] = mldsaRegisterA;
      state.txs[`${role}RegisterT`] = mldsaRegisterT;
    });
  }

  // The gates are bound to the account's address, so it is fixed (deterministic mint slot) before they exist.
  if (state.mintIndex === undefined) {
    state.mintIndex = (await nextMintIndex(desk)).toString();
    saveState(desk.network, state);
  }
  const mintIndex = BigInt(state.mintIndex);
  const predicted = predictAccount(desk, mintIndex);
  for (const role of GATE_ROLES) {
    await step(state, desk, `deploy the ${role} PQGate`, log, async () => {
      const gate = await deployGate(desk, predicted, mldsa.verifier, keys[role], GATE_ENTRYPOINTS[role]);
      state.gateAddresses = { ...state.gateAddresses, [role]: gate.address };
      state.txs[`deploy${role[0].toUpperCase()}${role.slice(1)}Gate`] = gate.hash;
      log(`  ${role} gate ${gate.address}`);
    });
  }
  const gates: PqGates = {
    sentinel: need(state.gateAddresses?.sentinel, "sentinel gate"),
    owner: need(state.gateAddresses?.owner, "owner gate"),
    recovery: need(state.gateAddresses?.recovery, "recovery gate"),
  };

  await step(state, desk, "mint Bloxchain account (official BasicFactory): broadcaster = sentinel gate", log, async () => {
    const { account, hash } = await mintAccount(desk, { index: mintIndex, broadcaster: gates.sentinel, recovery: gates.owner });
    state.account = account;
    state.txs.mintAccount = hash;
    log(`  account ${account}`);
  });
  const account = need(state.account, "account");

  await step(state, desk, "deploy TradeGuard", log, async () => {
    const guard = await deployArtifact(desk, "TradeGuard", [
      account,
      desk.network.uniswap.swapRouter02,
      desk.network.uniswap.universalRouter,
      DEFAULT_LIMITS,
      [
        { token: tokens.usd.address, feed: "0x0000000000000000000000000000000000000000" },
        { token: tokens.eth.address, feed: desk.network.chainlinkEthUsd },
      ],
      [POOL_FEE],
    ]);
    state.tradeGuard = guard.address;
    state.txs.deployTradeGuard = guard.hash;
  });
  const tradeGuard = need(state.tradeGuard, "tradeGuard");
  const tokenAddresses = [tokens.usd.address, tokens.eth.address];

  await step(state, desk, "guard batch: register swap/swapRouted/swapLarge/approve, whitelist TradeGuard and tokens", log, async () => {
    state.txs.guardBatch = await submitGuardBatch(desk, account, gates, guardActions(desk, tradeGuard, tokenAddresses));
  });
  await step(state, desk, `role batch: create ${TRADER_ROLE_NAME}, add agent, grant owner/recovery/broadcaster steps`, log, async () => {
    state.txs.roleBatch = await submitRoleBatch(desk, account, gates, roleActions(desk, desk.agent.address));
  });
  await step(state, desk, "flow readiness probe", log, () =>
    assertDeskReady(desk, account, desk.funder.address, tradeGuard, tokenAddresses),
  );

  await step(state, desk, "governed approvals: account allows TradeGuard to pull", log, async () => {
    state.txs.approveUsd = await governedApprove(desk, account, gates, tokens.usd, tradeGuard, parseUnits("10000", tokens.usd.decimals));
    state.txs.approveEth = await governedApprove(desk, account, gates, tokens.eth, tradeGuard, parseUnits("5", tokens.eth.decimals));
  });
  await step(state, desk, "fund account with kUSDC and kWETH", log, async () => {
    state.txs.fundUsd = await mintTokens(desk, desk.funder, tokens.usd, account, parseUnits("1000", tokens.usd.decimals));
    state.txs.fundEth = await mintTokens(desk, desk.funder, tokens.eth, account, parseUnits("0.5", tokens.eth.decimals));
  });

  await step(state, desk, "add the owner gate as a second broadcaster (for owner-approved early releases)", log, async () => {
    const { request, approval } = await addOwnerGateAsBroadcaster(desk, account, gates);
    state.txs.ownerGateBroadcasterRequest = request;
    state.txs.ownerGateBroadcasterApproval = approval;
  });
  await step(state, desk, "hand ownership to the owner gate and recovery to the recovery gate", log, async () => {
    Object.assign(state.txs, await handOwnershipToGates(desk, account, gates));
  });
  await step(state, desk, "verify: every protected role is a PQGate, the funder holds no role", log, () =>
    assertPostQuantumRoles(desk, account, gates),
  );
  saveState(desk.network, state);

  const deployment: Deployment = {
    version: 2,
    network: desk.network.name,
    chainId: desk.network.chainId,
    deployedAt: new Date().toISOString(),
    account,
    tradeGuard,
    gates,
    mldsa,
    tokens,
    pool: need(state.pool, "pool"),
    actors: { funder: desk.funder.address, agent: desk.agent.address, sentinelRelayer: desk.relayer.address },
    traderRole: { name: TRADER_ROLE_NAME, hash: TRADER_ROLE },
    txs: state.txs,
  };
  writeDeployment(deployment);
  return deployment;
}
