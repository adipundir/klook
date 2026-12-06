import { GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL, GuardController, TxAction } from "@bloxchain/sdk";
import {
  encodeAbiParameters,
  formatEther,
  keccak256,
  parseAbiParameters,
  parseEther,
  parseUnits,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { mockErc20Abi } from "../abis";
import type { Deployment, TokenInfo } from "../deployments";
import { deployArtifact } from "./artifacts";
import {
  BROADCASTER_ENTRYPOINTS,
  TRADER_ROLE,
  TRADER_ROLE_NAME,
  assertCompleted,
  assertDeskReady,
  guardActions,
  innerOutcomes,
  mintAccount,
  operationOf,
  roleActions,
  rotateBroadcaster,
  selectorOf,
  signNewMetaTx,
  submitGuardBatch,
  submitRoleBatch,
} from "./bloxchain";
import { ensureGas, loadState, saveState, writeDeployment, type Desk, type SetupState } from "./context";
import { deployGate, deployMldsaVerifier, registerMldsaKey, sentinelKey } from "./pq";
import { POOL_FEE, createPool, mintTokens } from "./uniswap";

/** Policy the desk starts with (USD, 8 decimals on-chain). */
export const DEFAULT_LIMITS = {
  routineCapUsd: 25n * 10n ** 8n,
  largeCapUsd: 500n * 10n ** 8n,
  dailyCapUsd: 100n * 10n ** 8n,
  maxSlippageBps: 100,
  maxOracleAge: 3600,
};

/** Gas the setup broadcaster burns: guard and role batches, two governed approvals, the rotation approval. */
const SETUP_BROADCASTER_GAS = 10_500_000n;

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
    for (const actor of [desk.owner, desk.broadcaster, desk.agent, desk.relayer]) {
      await desk.client.request({ method: "anvil_setBalance" as never, params: [actor.address, toHex(parseEther("10"))] as never });
    }
    log("  fork: set 10 ETH on every actor");
    return;
  }
  log(`  owner ${desk.owner.address} has ${formatEther(await desk.client.getBalance({ address: desk.owner.address }))} ETH`);
  // Only the setup broadcaster spends during setup; the agent and relayer are topped up when they first act.
  await ensureGas(desk, desk.broadcaster, SETUP_BROADCASTER_GAS);
}

/** Owner-signed, broadcaster-submitted `token.approve(tradeGuard, amount)` from the account (one-signature path). */
async function governedApprove(desk: Desk, account: Address, token: TokenInfo, spender: Address, amount: bigint): Promise<Hex> {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.owner,
    handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: token.address,
    operationType: operationOf("approve"),
    executionSelector: selectorOf("approve"),
    executionParams: encodeAbiParameters(parseAbiParameters("address, uint256"), [spender, amount]),
    gasLimit: 150_000n,
  });
  const gc = new GuardController(desk.client, desk.broadcaster.wallet, account, desk.chain);
  const result = await gc.requestAndApproveExecution(signed, { from: desk.broadcaster.address });
  assertCompleted(innerOutcomes(desk, account, await result.wait()), `approve ${token.symbol}`);
  const allowance = await desk.client.readContract({
    address: token.address,
    abi: mockErc20Abi,
    functionName: "allowance",
    args: [account, spender],
  });
  if (allowance !== amount) throw new Error(`approve ${token.symbol}: allowance is ${allowance}, expected ${amount}`);
  return result.hash;
}

/**
 * Idempotent: every step is recorded in .desk/state-<network>.json and skipped on re-run.
 * Ends by making the PQ gate the account's only broadcaster and writing deployments/<network>.json.
 */
export async function setup(desk: Desk, log: Log): Promise<Deployment> {
  let state = loadState(desk.network);
  // A restarted fork (or a reset chain) drops everything the state file remembers: start over.
  if (state.tokens && !(await desk.client.getCode({ address: state.tokens.usd.address }))) {
    log("recorded contracts are not on this chain (fresh fork?): starting setup over");
    state = { txs: {}, steps: {} };
  }
  const need = <T>(value: T | null | undefined, what: string): T => {
    if (value === undefined || value === null) throw new Error(`setup state is missing ${what}; delete .desk/state-${desk.network.name}.json to restart`);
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

  await step(state, desk, "mint Bloxchain account (official BasicFactory)", log, async () => {
    const { account, hash } = await mintAccount(desk);
    state.account = account;
    state.txs.mintAccount = hash;
    log(`  account ${account}`);
  });
  const account = need(state.account, "account");

  await step(state, desk, "deploy TradeGuard", log, async () => {
    const guard = await deployArtifact(desk, "TradeGuard", [
      account,
      desk.network.uniswap.swapRouter02,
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

  await step(state, desk, "guard batch: register swap/swapLarge/approve + whitelist targets", log, async () => {
    state.txs.guardBatch = await submitGuardBatch(desk, account, guardActions(desk, tradeGuard, tokenAddresses));
  });
  await step(state, desk, `role batch: create ${TRADER_ROLE_NAME}, add agent, grant steps`, log, async () => {
    state.txs.roleBatch = await submitRoleBatch(desk, account, roleActions(desk, desk.agent.address));
  });
  await step(state, desk, "flow readiness probe", log, () => assertDeskReady(desk, account, tradeGuard, tokenAddresses));

  await step(state, desk, "governed approvals: account allows TradeGuard to pull", log, async () => {
    state.txs.approveUsd = await governedApprove(desk, account, tokens.usd, tradeGuard, parseUnits("10000", tokens.usd.decimals));
    state.txs.approveEth = await governedApprove(desk, account, tokens.eth, tradeGuard, parseUnits("5", tokens.eth.decimals));
  });
  await step(state, desk, "fund account with kUSDC and kWETH", log, async () => {
    state.txs.fundUsd = await mintTokens(desk, desk.owner, tokens.usd, account, parseUnits("1000", tokens.usd.decimals));
    state.txs.fundEth = await mintTokens(desk, desk.owner, tokens.eth, account, parseUnits("0.5", tokens.eth.decimals));
  });

  const key = sentinelKey();
  await step(state, desk, "deploy ML-DSA-44 verifier", log, async () => {
    const deployed = await deployMldsaVerifier(desk);
    state.mldsa = { verifier: deployed.verifier, keyFactory: deployed.factory, publicKeyHash: keccak256(key.publicKey) };
    Object.assign(state.txs, deployed.txs);
  });
  const mldsa = need(state.mldsa, "mldsa");
  await step(state, desk, "register the sentinel's ML-DSA-44 key (fast path)", log, async () => {
    Object.assign(state.txs, await registerMldsaKey(desk, mldsa.keyFactory, key));
  });

  await step(state, desk, "deploy PQGate", log, async () => {
    const gate = await deployGate(desk, account, mldsa.verifier, key, BROADCASTER_ENTRYPOINTS);
    state.pqGate = gate.address;
    state.txs.deployPqGate = gate.hash;
  });
  const pqGate = need(state.pqGate, "pqGate");

  await step(state, desk, "rotate broadcaster: setup EOA -> PQGate", log, async () => {
    const { request, approval } = await rotateBroadcaster(desk, account, pqGate);
    state.txs.broadcasterRequest = request;
    state.txs.broadcasterApproval = approval;
  });
  // The setup EOA holds no role after the rotation; give its leftover gas back for the agent and relayer.
  await step(state, desk, "return the setup broadcaster's leftover gas to the owner", log, async () => {
    if (desk.network.name === "base-sepolia-fork") return;
    const balance = await desk.client.getBalance({ address: desk.broadcaster.address });
    const { maxFeePerGas } = await desk.client.estimateFeesPerGas();
    const keep = 21_000n * maxFeePerGas * 2n; // transfer gas plus room for Base's L1 data fee
    if (balance <= keep) return;
    const hash = await desk.broadcaster.wallet.sendTransaction({
      to: desk.owner.address,
      value: balance - keep,
      account: desk.broadcaster.account,
      chain: desk.chain,
    });
    await desk.client.waitForTransactionReceipt({ hash });
    log(`  returned ${formatEther(balance - keep)} ETH`);
  });
  saveState(desk.network, state);

  const deployment: Deployment = {
    network: desk.network.name,
    chainId: desk.network.chainId,
    deployedAt: new Date().toISOString(),
    account,
    tradeGuard,
    pqGate,
    mldsa,
    tokens,
    pool: need(state.pool, "pool"),
    actors: {
      owner: desk.owner.address,
      agent: desk.agent.address,
      recovery: desk.recovery.address,
      setupBroadcaster: desk.broadcaster.address,
      sentinelRelayer: desk.relayer.address,
    },
    traderRole: { name: TRADER_ROLE_NAME, hash: TRADER_ROLE },
    txs: state.txs,
  };
  writeDeployment(deployment);
  return deployment;
}
