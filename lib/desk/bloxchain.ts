import {
  BasicFactory,
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL,
  GUARD_CONTROLLER_OPERATION_TYPES as GC_OP,
  GuardConfigActionType,
  GuardController,
  MetaTransactionSigner,
  OPERATION_TYPES as SO_OP,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC_SEL,
  RUNTIME_RBAC_OPERATION_TYPES as RBAC_OP,
  RoleConfigActionType,
  SECURITY_FUNCTION_SELECTORS as SO_SEL,
  SecureOwnable,
  TxAction,
  TxStatus,
  assertNetworkIsOfficial,
  basicFactorySendGasLimit,
  createBitmapFromActions,
  encodeAddFunctionToRole,
  encodeAddTargetToWhitelist,
  encodeAddWallet,
  encodeCreateRole,
  encodeRegisterFunction,
  flowReadiness,
  formatFlowReadiness,
  getBitValue,
  getOfficialAddress,
  getOfficialBasicMint,
  guardConfigBatchExecutionParams,
  metaTxDeadlineFor,
  resolveOfficialNetwork,
  roleConfigBatchExecutionParams,
  updateRecoveryExecutionParams,
  type GuardConfigAction,
  type MetaTransaction,
  type RoleConfigAction,
} from "@bloxchain/sdk";
import { basicAccountAbi, engineBloxAbi } from "@bloxchain/sdk/abi";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  encodeFunctionData,
  keccak256,
  parseEventLogs,
  toBytes,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type { GateRole, PqGates } from "../deployments";
import { ensureGas, type Actor, type Desk } from "./context";
import { GATE_SUBMIT_GAS, gateKey, signForGate, submitViaGate, type MldsaKey } from "./pq";

// ============ What the desk registers on the account ============

export const TIME_LOCK_SEC = 86_400n; // BasicAccount floor (1 day)
export const TRADER_ROLE_NAME = "KLOOK_TRADER";
export const TRADER_ROLE = keccak256(toBytes(TRADER_ROLE_NAME));

/** Built-in BasicAccount schema `transfer(address,uint256)`; time-delay actions only. */
export const ERC20_TRANSFER_SELECTOR = EngineBlox.ERC20_TRANSFER_SELECTOR as Hex;
export const ERC20_TRANSFER_OPERATION = keccak256(toBytes("ERC20_TRANSFER"));

export const DESK_FUNCTIONS = {
  swap: {
    signature: "swap(address,address,uint24,uint256,uint256,bytes32)",
    operation: "KLOOK_SWAP",
    actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
  },
  swapLarge: {
    signature: "swapLarge(address,address,uint24,uint256,uint256,bytes32)",
    operation: "KLOOK_SWAP_LARGE",
    actions: [
      TxAction.EXECUTE_TIME_DELAY_REQUEST,
      TxAction.EXECUTE_TIME_DELAY_APPROVE,
      TxAction.EXECUTE_TIME_DELAY_CANCEL,
      TxAction.SIGN_META_APPROVE,
      TxAction.SIGN_META_CANCEL,
      TxAction.EXECUTE_META_APPROVE,
      TxAction.EXECUTE_META_CANCEL,
    ],
  },
  approve: {
    signature: "approve(address,uint256)",
    operation: "KLOOK_TOKEN_APPROVE",
    actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
  },
} as const;

export type DeskFunction = keyof typeof DESK_FUNCTIONS;
export const selectorOf = (fn: DeskFunction): Hex => toFunctionSelector(DESK_FUNCTIONS[fn].signature);
export const operationOf = (fn: DeskFunction): Hex => keccak256(toBytes(DESK_FUNCTIONS[fn].operation));

interface Grant {
  role: Hex;
  selector: Hex;
  actions: TxAction[];
  /** Self-registered selectors must name themselves; built-in handlers name themselves too. */
  handlers: Hex[];
}

/** Every grant the desk needs, in the order the role batch applies them. */
export function deskGrants(): Grant[] {
  const swap = selectorOf("swap");
  const swapLarge = selectorOf("swapLarge");
  const approve = selectorOf("approve");
  const raa = GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex;
  const ewt = GC_SEL.EXECUTE_WITH_TIMELOCK_SELECTOR as Hex;
  const approveMeta = GC_SEL.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex;
  const cancel = GC_SEL.CANCEL_TIMELOCK_EXECUTION_SELECTOR as Hex;
  const owner = EngineBlox.OWNER_ROLE as Hex;
  const recovery = EngineBlox.RECOVERY_ROLE as Hex;
  const broadcaster = EngineBlox.BROADCASTER_ROLE as Hex;
  const timeDelay = [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL];
  return [
    // Agent (ECDSA): one signature on swap; swapLarge only as a held request. It also signs the early approval of a
    // held request, which lands only through the owner gate, so it needs the owner's ML-DSA-44 signature too.
    { role: TRADER_ROLE, selector: raa, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [raa] },
    { role: TRADER_ROLE, selector: ewt, actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST], handlers: [ewt] },
    { role: TRADER_ROLE, selector: approveMeta, actions: [TxAction.SIGN_META_APPROVE], handlers: [approveMeta] },
    { role: TRADER_ROLE, selector: swap, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [swap] },
    {
      role: TRADER_ROLE,
      selector: swapLarge,
      actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.SIGN_META_APPROVE],
      handlers: [swapLarge],
    },
    // Owner (the funder during setup, the owner PQGate after): TradeGuard allowances at setup, approve or cancel
    // held trades, and withdrawals behind the time lock.
    { role: owner, selector: approve, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [approve] },
    {
      role: owner,
      selector: swapLarge,
      actions: [TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL],
      handlers: [swapLarge],
    },
    { role: owner, selector: ERC20_TRANSFER_SELECTOR, actions: timeDelay, handlers: [ERC20_TRANSFER_SELECTOR] },
    // Recovery (cold PQGate): veto any held trade or withdrawal.
    { role: recovery, selector: cancel, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL], handlers: [cancel] },
    { role: recovery, selector: swapLarge, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL], handlers: [swapLarge] },
    {
      role: recovery,
      selector: ERC20_TRANSFER_SELECTOR,
      actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL],
      handlers: [ERC20_TRANSFER_SELECTOR],
    },
    // Broadcasters (the sentinel gate and the owner gate) submit what the signers authorised.
    { role: broadcaster, selector: swap, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE], handlers: [swap] },
    { role: broadcaster, selector: approve, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE], handlers: [approve] },
    { role: broadcaster, selector: swapLarge, actions: [TxAction.EXECUTE_META_APPROVE], handlers: [swapLarge] },
  ];
}

/**
 * Account entry points each PQGate may forward. The account still checks every signer and role; the lists keep
 * each key to its job: the sentinel cannot approve held trades, and only the owner gate submits early approvals.
 */
export const GATE_ENTRYPOINTS: Record<GateRole, Hex[]> = {
  sentinel: [
    GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    // Setup only: the funder's signed configuration while it still owns the account.
    GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR as Hex,
    RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR as Hex,
    SO_SEL.UPDATE_BROADCASTER_APPROVE_META_SELECTOR as Hex,
    SO_SEL.UPDATE_RECOVERY_META_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_APPROVE_META_SELECTOR as Hex,
  ],
  owner: [
    GC_SEL.CANCEL_TIMELOCK_EXECUTION_SELECTOR as Hex,
    GC_SEL.APPROVE_TIMELOCK_EXECUTION_SELECTOR as Hex,
    GC_SEL.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex,
    GC_SEL.EXECUTE_WITH_TIMELOCK_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_REQUEST_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_DELAYED_APPROVAL_SELECTOR as Hex,
    SO_SEL.UPDATE_BROADCASTER_REQUEST_SELECTOR as Hex,
    SO_SEL.UPDATE_BROADCASTER_DELAYED_APPROVAL_SELECTOR as Hex,
    SO_SEL.UPDATE_BROADCASTER_CANCELLATION_SELECTOR as Hex,
  ],
  recovery: [
    GC_SEL.CANCEL_TIMELOCK_EXECUTION_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_REQUEST_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_DELAYED_APPROVAL_SELECTOR as Hex,
    SO_SEL.TRANSFER_OWNERSHIP_CANCELLATION_SELECTOR as Hex,
  ],
};

// ============ Official network ============

export function officialNetwork(chainId: number) {
  const network = resolveOfficialNetwork(official as Parameters<typeof resolveOfficialNetwork>[0], chainId);
  assertNetworkIsOfficial(network);
  return network;
}

/** Definition libraries the batch encoders need, from the official catalog for this chain. */
function definitionAddresses(desk: Desk) {
  const network = officialNetwork(desk.chain.id);
  return {
    guard: getOfficialAddress(network, "GuardControllerDefinitions"),
    rbac: getOfficialAddress(network, "RuntimeRBACDefinitions"),
    secureOwnable: getOfficialAddress(network, "SecureOwnableDefinitions"),
  };
}

// ============ Minting ============

/** The account the funder's deterministic mint lands on at `index` (salt 0); computable before it exists. */
export function predictAccount(desk: Desk, index: bigint): Address {
  const { factory, implementation } = getOfficialBasicMint(officialNetwork(desk.chain.id));
  const funder = desk.funder.address;
  return BasicFactory.computeCloneAddress(factory, implementation, { deployer: funder, initialOwner: funder, index });
}

/** The funder's lowest unused deterministic slot. */
export async function nextMintIndex(desk: Desk): Promise<bigint> {
  for (let index = 0n; ; index++) {
    if (((await desk.client.getCode({ address: predictAccount(desk, index) })) ?? "0x") === "0x") return index;
  }
}

/**
 * Mints the account from the official BasicFactory at a known slot, so the gates can be deployed against its address
 * first and the funder's wallet alone finds it later. The funder owns it only until `handOwnershipToGates`.
 */
export async function mintAccount(
  desk: Desk,
  opts: { index: bigint; broadcaster: Address; recovery: Address },
): Promise<{ account: Address; hash: Hex }> {
  const network = officialNetwork(desk.chain.id);
  const { factory } = getOfficialBasicMint(network);
  const basicFactory = new BasicFactory(desk.client, desk.funder.wallet, factory, desk.chain, basicFactorySendGasLimit(network));
  const result = await basicFactory.cloneBloxDeterministic(
    {
      initialOwner: desk.funder.address,
      broadcaster: opts.broadcaster,
      recovery: opts.recovery,
      timeLockPeriodSec: TIME_LOCK_SEC,
      index: opts.index,
    },
    { from: desk.funder.address },
  );
  const receipt = await result.wait();
  const account = basicFactory.cloneAddressFromReceipt(receipt);
  if (!account) throw new Error(`mint ${result.hash}: no BloxCloned event`);
  const predicted = predictAccount(desk, opts.index);
  if (account.toLowerCase() !== predicted.toLowerCase()) throw new Error(`minted ${account}, gates expect ${predicted}`);
  return { account, hash: result.hash };
}

// ============ Readers and signing ============

/** Registry views are permissioned; read as a role holder (the owner gate on a finished desk). */
export const guardReader = (desk: Desk, account: Address, readAs: Address) =>
  new GuardController(desk.client, undefined, account, desk.chain, readAs);

export interface NewMetaTx {
  account: Address;
  signer: Actor;
  handlerSelector: Hex;
  action: TxAction;
  target: Address;
  operationType: Hex;
  executionSelector: Hex;
  executionParams: Hex;
  gasLimit: bigint;
  ttlSec?: number;
}

export async function signNewMetaTx(desk: Desk, tx: NewMetaTx): Promise<MetaTransaction> {
  const base = new GuardController(desk.client, undefined, tx.account, desk.chain);
  const metaTxParams = await base.createMetaTxParams(
    tx.account,
    tx.handlerSelector,
    tx.action,
    await metaTxDeadlineFor(desk.client, tx.ttlSec ?? 600),
    0n,
    tx.signer.address,
  );
  const signer = new MetaTransactionSigner(desk.client, tx.signer.wallet, tx.account, desk.chain);
  const unsigned = await signer.createUnsignedMetaTransactionForNew(
    {
      requester: tx.signer.address,
      target: tx.target,
      value: 0n,
      gasLimit: tx.gasLimit,
      operationType: tx.operationType,
      executionSelector: tx.executionSelector,
      executionParams: tx.executionParams,
    },
    metaTxParams,
  );
  return signer.signMetaTransactionWithWallet(unsigned);
}

export async function signExistingMetaTx(
  desk: Desk,
  account: Address,
  signer: Actor,
  txId: bigint,
  handlerSelector: Hex,
  action: TxAction,
  ttlSec = 600,
): Promise<MetaTransaction> {
  const base = new GuardController(desk.client, undefined, account, desk.chain);
  const metaTxParams = await base.createMetaTxParams(
    account,
    handlerSelector,
    action,
    await metaTxDeadlineFor(desk.client, ttlSec),
    0n,
    signer.address,
  );
  const metaSigner = new MetaTransactionSigner(desk.client, signer.wallet, account, desk.chain);
  const unsigned = await metaSigner.createUnsignedMetaTransactionForExisting(txId, metaTxParams);
  return metaSigner.signMetaTransactionWithWallet(unsigned);
}

/** Account entry points that take one signed meta-transaction. */
type MetaEntrypoint =
  | "requestAndApproveExecution"
  | "approveTimeLockExecutionWithMetaTx"
  | "guardConfigBatchRequestAndApprove"
  | "roleConfigBatchRequestAndApprove"
  | "updateBroadcasterApprovalWithMetaTx"
  | "updateRecoveryRequestAndApprove"
  | "transferOwnershipApprovalWithMetaTx";

/** Calldata for an account entry point that takes one signed meta-transaction. */
export function accountCall(functionName: MetaEntrypoint, metaTx: MetaTransaction): Hex {
  // The SDK's MetaTransaction is the ABI tuple; viem cannot unify the two inferred shapes.
  return encodeFunctionData({ abi: basicAccountAbi, functionName, args: [metaTx as never] });
}

/** Calldata for a direct account call a gate makes as `msg.sender` (owner or recovery actions). */
export function directCall(
  functionName: "cancelTimeLockExecution" | "approveTimeLockExecution" | "transferOwnershipRequest" | "executeWithTimeLock",
  args: readonly unknown[] = [],
): Hex {
  return encodeFunctionData({ abi: basicAccountAbi, functionName, args: args as never });
}

// ============ Inner outcomes ============

export interface Outcome {
  txId: bigint;
  status: number;
  statusName: string;
}

export function innerOutcomes(desk: Desk, account: Address, receipt: TransactionReceipt): Outcome[] {
  const reader = new GuardController(desk.client, undefined, account, desk.chain);
  return reader.readInnerOutcomes(receipt).map((o) => ({ txId: o.txId, status: o.status, statusName: o.statusName }));
}

export function assertCompleted(outcomes: Outcome[], label: string): void {
  if (outcomes.length === 0) throw new Error(`${label}: no inner record on the receipt`);
  const bad = outcomes.find((o) => o.status !== TxStatus.COMPLETED);
  if (bad) throw new Error(`${label}: inner record ${bad.txId} is ${bad.statusName}`);
}

/** txIds of records the account created or moved in this receipt (PENDING included). */
export function txIdsFromReceipt(account: Address, receipt: TransactionReceipt): bigint[] {
  const logs = parseEventLogs({ abi: engineBloxAbi, logs: receipt.logs, strict: false }).filter(
    (log) => log.address.toLowerCase() === account.toLowerCase(),
  );
  const ids = new Set<bigint>();
  for (const log of logs) {
    const args: unknown = log.args;
    if (args && typeof args === "object" && "txId" in args && typeof args.txId === "bigint") ids.add(args.txId);
  }
  return [...ids];
}

// ============ PQGate submission ============

export interface GateResult {
  hash: Hex;
  receipt: TransactionReceipt;
  outcomes: Outcome[];
}

/**
 * Signs `call` with `key` over the gate's digest and relays it. `force` skips simulation and sends with a fixed gas
 * limit, so a call the chain rejects still lands as a visible revert (attack demos).
 */
export async function viaGate(
  desk: Desk,
  account: Address,
  gate: Address,
  key: MldsaKey,
  call: Hex,
  opts: { force?: boolean; budgetGas?: bigint } = {},
): Promise<GateResult> {
  const signature = await signForGate(desk, gate, call, key);
  await ensureGas(desk, desk.relayer, opts.budgetGas ?? GATE_SUBMIT_GAS);
  const { hash, receipt } = await submitViaGate(desk, gate, call, signature, desk.relayer, opts.force ?? false);
  return { hash, receipt, outcomes: receipt.status === "success" ? innerOutcomes(desk, account, receipt) : [] };
}

/** Funder-signed setup calls, submitted by the sentinel gate (the account's broadcaster from birth). */
async function funderViaSentinel(desk: Desk, account: Address, gates: PqGates, call: Hex, label: string, budgetGas: bigint) {
  const result = await viaGate(desk, account, gates.sentinel, gateKey("sentinel"), call, { budgetGas });
  assertCompleted(result.outcomes, label);
  return result.hash;
}

// ============ Setup configuration (funder signs while it owns the account; the sentinel gate submits) ============

export async function submitGuardBatch(desk: Desk, account: Address, gates: PqGates, actions: GuardConfigAction[]) {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.funder,
    handlerSelector: GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: account,
    operationType: GC_OP.CONTROLLER_CONFIG_BATCH as Hex,
    executionSelector: GC_SEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: guardConfigBatchExecutionParams(desk.client, definitionAddresses(desk).guard, actions),
    gasLimit: 0n,
  });
  return funderViaSentinel(desk, account, gates, accountCall("guardConfigBatchRequestAndApprove", signed), "guard config batch", 9_000_000n);
}

export async function submitRoleBatch(desk: Desk, account: Address, gates: PqGates, actions: RoleConfigAction[]) {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.funder,
    handlerSelector: RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: account,
    operationType: RBAC_OP.ROLE_CONFIG_BATCH as Hex,
    executionSelector: RBAC_SEL.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: roleConfigBatchExecutionParams(desk.client, definitionAddresses(desk).rbac, actions),
    gasLimit: 0n,
  });
  return funderViaSentinel(desk, account, gates, accountCall("roleConfigBatchRequestAndApprove", signed), "role config batch", 12_000_000n);
}

/** Funder-signed `token.approve(spender, amount)` from the account (one-signature path), submitted by the sentinel gate. */
export async function submitGovernedApprove(
  desk: Desk,
  account: Address,
  gates: PqGates,
  token: Address,
  data: { selector: Hex; operationType: Hex; params: Hex },
) {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.funder,
    handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: token,
    operationType: data.operationType,
    executionSelector: data.selector,
    executionParams: data.params,
    gasLimit: 150_000n,
  });
  return funderViaSentinel(desk, account, gates, accountCall("requestAndApproveExecution", signed), "governed approve", 5_000_000n);
}

/** Register the desk's selectors and whitelist their targets (TradeGuard, and the tokens for allowances and withdrawals). */
export function guardActions(desk: Desk, tradeGuard: Address, tokens: Address[]): GuardConfigAction[] {
  const defs = definitionAddresses(desk).guard;
  const register = (fn: DeskFunction): GuardConfigAction => ({
    actionType: GuardConfigActionType.REGISTER_FUNCTION,
    data: encodeRegisterFunction(desk.client, defs, DESK_FUNCTIONS[fn].signature, DESK_FUNCTIONS[fn].operation, [
      ...DESK_FUNCTIONS[fn].actions,
    ]),
  });
  const whitelist = (selector: Hex, target: Address): GuardConfigAction => ({
    actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
    data: encodeAddTargetToWhitelist(desk.client, defs, selector, target),
  });
  return [
    register("swap"),
    register("swapLarge"),
    register("approve"),
    whitelist(selectorOf("swap"), tradeGuard),
    whitelist(selectorOf("swapLarge"), tradeGuard),
    ...tokens.map((token) => whitelist(selectorOf("approve"), token)),
    ...tokens.map((token) => whitelist(ERC20_TRANSFER_SELECTOR, token)),
  ];
}

/** Create the trader role, add the agent, and grant every step. */
export function roleActions(desk: Desk, agent: Address): RoleConfigAction[] {
  const defs = definitionAddresses(desk).rbac;
  const grants = deskGrants().map(
    (grant): RoleConfigAction => ({
      actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
      data: encodeAddFunctionToRole(desk.client, defs, grant.role, {
        functionSelector: grant.selector,
        grantedActionsBitmap: getBitValue(createBitmapFromActions(grant.actions)),
        handlerForSelectors: grant.handlers,
      }),
    }),
  );
  return [
    { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(desk.client, defs, TRADER_ROLE_NAME, 1n) },
    { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(desk.client, defs, TRADER_ROLE, agent) },
    ...grants,
  ];
}

/** Probes the flows the desk relies on; throws with every missing row named. Read as the current owner. */
export async function assertDeskReady(desk: Desk, account: Address, readAs: Address, tradeGuard: Address, tokens: Address[]) {
  const reader = guardReader(desk, account, readAs);
  const owner = EngineBlox.OWNER_ROLE as Hex;
  const recovery = EngineBlox.RECOVERY_ROLE as Hex;
  const broadcaster = EngineBlox.BROADCASTER_ROLE as Hex;
  const checks = [
    {
      selector: selectorOf("swap"),
      targets: [tradeGuard],
      roles: [
        { role: TRADER_ROLE, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE] },
        { role: broadcaster, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE] },
      ],
    },
    {
      selector: selectorOf("swapLarge"),
      targets: [tradeGuard],
      roles: [
        { role: TRADER_ROLE, actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.SIGN_META_APPROVE] },
        { role: owner, actions: [TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL] },
        { role: recovery, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL] },
        { role: broadcaster, actions: [TxAction.EXECUTE_META_APPROVE] },
      ],
    },
    {
      selector: selectorOf("approve"),
      targets: tokens,
      roles: [
        { role: owner, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE] },
        { role: broadcaster, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE] },
      ],
    },
    {
      selector: ERC20_TRANSFER_SELECTOR,
      targets: tokens,
      roles: [
        {
          role: owner,
          actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL],
        },
        { role: recovery, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL] },
      ],
    },
  ];
  for (const check of checks) {
    const readiness = await flowReadiness(reader, { ...check, accountAddress: account });
    if (!readiness.open) throw new Error(`flow ${check.selector} not ready:\n${formatFlowReadiness(readiness)}`);
  }
}

// ============ Handing every protected role to a PQGate ============

/** The funder (still owner) adds the owner gate as a second broadcaster: request, then a signed approval. */
export async function addOwnerGateAsBroadcaster(desk: Desk, account: Address, gates: PqGates) {
  const asFunder = new SecureOwnable(desk.client, desk.funder.wallet, account, desk.chain);
  const request = await asFunder.updateBroadcasterRequest(gates.owner, zeroAddress, { from: desk.funder.address });
  const [txId] = txIdsFromReceipt(account, await request.wait());
  if (txId === undefined) throw new Error(`broadcaster request ${request.hash}: no txId`);
  const signed = await signExistingMetaTx(
    desk,
    account,
    desk.funder,
    txId,
    SO_SEL.UPDATE_BROADCASTER_APPROVE_META_SELECTOR as Hex,
    TxAction.SIGN_META_APPROVE,
  );
  const approval = await funderViaSentinel(
    desk,
    account,
    gates,
    accountCall("updateBroadcasterApprovalWithMetaTx", signed),
    "add owner gate as broadcaster",
    5_000_000n,
  );
  return { request: request.hash, approval };
}

/**
 * Ownership moves to the recovery address recorded at request time, so the account is minted with the owner gate as
 * recovery: the owner gate requests the transfer (ML-DSA-44), the funder moves recovery to the recovery gate, then the
 * funder approves the transfer with a signature. No time lock is waited out, and the funder ends with no role.
 */
export async function handOwnershipToGates(desk: Desk, account: Address, gates: PqGates) {
  const request = await viaGate(desk, account, gates.owner, gateKey("owner"), directCall("transferOwnershipRequest"), {
    budgetGas: 7_000_000n,
  });
  const [txId] = txIdsFromReceipt(account, request.receipt);
  if (txId === undefined) throw new Error(`ownership transfer request ${request.hash}: no txId`);

  const recoverySigned = await signNewMetaTx(desk, {
    account,
    signer: desk.funder,
    handlerSelector: SO_SEL.UPDATE_RECOVERY_META_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: account,
    operationType: SO_OP.RECOVERY_UPDATE as Hex,
    executionSelector: SO_SEL.UPDATE_RECOVERY_SELECTOR as Hex,
    executionParams: await updateRecoveryExecutionParams(desk.client, definitionAddresses(desk).secureOwnable, gates.recovery),
    gasLimit: 0n,
  });
  const recoveryUpdate = await funderViaSentinel(
    desk,
    account,
    gates,
    accountCall("updateRecoveryRequestAndApprove", recoverySigned),
    "recovery update",
    5_000_000n,
  );

  const approvalSigned = await signExistingMetaTx(
    desk,
    account,
    desk.funder,
    txId,
    SO_SEL.TRANSFER_OWNERSHIP_APPROVE_META_SELECTOR as Hex,
    TxAction.SIGN_META_APPROVE,
  );
  const ownershipApproval = await funderViaSentinel(
    desk,
    account,
    gates,
    accountCall("transferOwnershipApprovalWithMetaTx", approvalSigned),
    "ownership transfer",
    5_000_000n,
  );
  return { ownershipRequest: request.hash, recoveryUpdate, ownershipApproval };
}

/** Reads the finished account and throws unless every protected role is a gate and the funder holds nothing. */
export async function assertPostQuantumRoles(desk: Desk, account: Address, gates: PqGates) {
  const reader = guardReader(desk, account, gates.owner);
  const [owner, recovery, broadcasters, funderRoles] = await Promise.all([
    reader.owner(),
    reader.getRecovery(),
    reader.getBroadcasters(),
    reader.getWalletRoles(desk.funder.address),
  ]);
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  const problems = [
    !same(owner, gates.owner) && `owner is ${owner}, expected the owner gate ${gates.owner}`,
    !same(recovery, gates.recovery) && `recovery is ${recovery}, expected the recovery gate ${gates.recovery}`,
    !(broadcasters.length === 2 && [gates.sentinel, gates.owner].every((g) => broadcasters.some((b) => same(b, g)))) &&
      `broadcasters are ${broadcasters.join(", ")}, expected the sentinel and owner gates`,
    funderRoles.length > 0 && `the funder still holds ${funderRoles.length} role(s)`,
  ].filter(Boolean);
  if (problems.length > 0) throw new Error(`post-quantum handoff incomplete: ${problems.join("; ")}`);
}
