import {
  BasicFactory,
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL,
  GUARD_CONTROLLER_OPERATION_TYPES as GC_OP,
  GuardConfigActionType,
  GuardController,
  MetaTransactionSigner,
  RUNTIME_RBAC_FUNCTION_SELECTORS as RBAC_SEL,
  RUNTIME_RBAC_OPERATION_TYPES as RBAC_OP,
  RoleConfigActionType,
  RuntimeRBAC,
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
  type GuardConfigAction,
  type MetaTransaction,
  type RoleConfigAction,
} from "@bloxchain/sdk";
import { engineBloxAbi, guardControllerAbi } from "@bloxchain/sdk/abi";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  encodeFunctionData,
  keccak256,
  parseEventLogs,
  toBytes,
  toFunctionSelector,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type { Actor, Desk } from "./context";

// ============ What the desk registers on the account ============

export const TIME_LOCK_SEC = 86_400n; // BasicAccount floor (1 day)
export const TRADER_ROLE_NAME = "KLOOK_TRADER";
export const TRADER_ROLE = keccak256(toBytes(TRADER_ROLE_NAME));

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
  const owner = EngineBlox.OWNER_ROLE as Hex;
  const broadcaster = EngineBlox.BROADCASTER_ROLE as Hex;
  return [
    // Agent: one signature on swap only, request-only on swapLarge, plus the two handler gates.
    { role: TRADER_ROLE, selector: raa, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [raa] },
    { role: TRADER_ROLE, selector: ewt, actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST], handlers: [ewt] },
    { role: TRADER_ROLE, selector: swap, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [swap] },
    { role: TRADER_ROLE, selector: swapLarge, actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST], handlers: [swapLarge] },
    // Owner: token allowances for TradeGuard, and the review of held large trades.
    { role: owner, selector: approve, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE], handlers: [approve] },
    {
      role: owner,
      selector: swapLarge,
      actions: [
        TxAction.EXECUTE_TIME_DELAY_APPROVE,
        TxAction.EXECUTE_TIME_DELAY_CANCEL,
        TxAction.SIGN_META_APPROVE,
        TxAction.SIGN_META_CANCEL,
      ],
      handlers: [swapLarge],
    },
    // Broadcaster role (the PQ gate after rotation): may submit what the signers authorised.
    { role: broadcaster, selector: swap, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE], handlers: [swap] },
    { role: broadcaster, selector: approve, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE], handlers: [approve] },
    {
      role: broadcaster,
      selector: swapLarge,
      actions: [TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL],
      handlers: [swapLarge],
    },
  ];
}

/** Account entry points the PQ gate may forward (everything a broadcaster can submit). */
export const BROADCASTER_ENTRYPOINTS: Hex[] = [
  GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
  GC_SEL.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex,
  GC_SEL.CANCEL_TIMELOCK_EXECUTION_META_SELECTOR as Hex,
  GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR as Hex,
  RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR as Hex,
  SO_SEL.UPDATE_BROADCASTER_APPROVE_META_SELECTOR as Hex,
  SO_SEL.UPDATE_BROADCASTER_CANCEL_META_SELECTOR as Hex,
];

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
  };
}

/**
 * Mints the account at the owner's next free deterministic slot (salt 0, index 0, 1, …) so the owner
 * wallet alone finds it later: `predictClone(owner, owner, index)` is computable offline.
 */
export async function mintAccount(desk: Desk): Promise<{ account: Address; hash: Hex }> {
  const network = officialNetwork(desk.chain.id);
  const { factory, implementation } = getOfficialBasicMint(network);
  const basicFactory = new BasicFactory(desk.client, desk.owner.wallet, factory, desk.chain, basicFactorySendGasLimit(network));
  const owner = desk.owner.address;
  let index = 0n;
  for (;;) {
    const predicted = BasicFactory.computeCloneAddress(factory, implementation, { deployer: owner, initialOwner: owner, index });
    if (((await desk.client.getCode({ address: predicted })) ?? "0x") === "0x") break;
    index++;
  }
  const result = await basicFactory.cloneBloxDeterministic(
    {
      initialOwner: owner,
      broadcaster: desk.broadcaster.address,
      recovery: desk.recovery.address,
      timeLockPeriodSec: TIME_LOCK_SEC,
      index,
    },
    { from: owner },
  );
  const receipt = await result.wait();
  const account = basicFactory.cloneAddressFromReceipt(receipt);
  if (!account) throw new Error(`mint ${result.hash}: no BloxCloned event`);
  return { account, hash: result.hash };
}

// ============ Readers and signing ============

/** Registry views are permissioned; read as the owner. */
export const guardReader = (desk: Desk, account: Address) =>
  new GuardController(desk.client, desk.owner.wallet, account, desk.chain, desk.owner.address);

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

/** Calldata for an account entry point that takes one signed meta-transaction. */
export function accountCall(
  functionName:
    | "requestAndApproveExecution"
    | "approveTimeLockExecutionWithMetaTx"
    | "cancelTimeLockExecutionWithMetaTx"
    | "guardConfigBatchRequestAndApprove",
  metaTx: MetaTransaction,
): Hex {
  // The SDK's MetaTransaction is the ABI tuple; viem cannot unify the two inferred shapes.
  return encodeFunctionData({ abi: guardControllerAbi, functionName, args: [metaTx as never] });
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

// ============ Config batches (owner signs, current broadcaster EOA submits) ============

export async function submitGuardBatch(desk: Desk, account: Address, actions: GuardConfigAction[]) {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.owner,
    handlerSelector: GC_SEL.GUARD_CONFIG_BATCH_META_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: account,
    operationType: GC_OP.CONTROLLER_CONFIG_BATCH as Hex,
    executionSelector: GC_SEL.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: guardConfigBatchExecutionParams(desk.client, definitionAddresses(desk).guard, actions),
    gasLimit: 0n,
  });
  const gc = new GuardController(desk.client, desk.broadcaster.wallet, account, desk.chain);
  const result = await gc.guardConfigBatchRequestAndApprove(signed, {
    from: desk.broadcaster.address,
    gas: 3_600_000n, // measured 3.20M on a Base Sepolia fork
  });
  const receipt = await result.wait();
  assertCompleted(innerOutcomes(desk, account, receipt), "guard config batch");
  return result.hash;
}

export async function submitRoleBatch(desk: Desk, account: Address, actions: RoleConfigAction[]) {
  const signed = await signNewMetaTx(desk, {
    account,
    signer: desk.owner,
    handlerSelector: RBAC_SEL.ROLE_CONFIG_BATCH_META_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: account,
    operationType: RBAC_OP.ROLE_CONFIG_BATCH as Hex,
    executionSelector: RBAC_SEL.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR as Hex,
    executionParams: roleConfigBatchExecutionParams(desk.client, definitionAddresses(desk).rbac, actions),
    gasLimit: 0n,
  });
  const rbac = new RuntimeRBAC(desk.client, desk.broadcaster.wallet, account, desk.chain);
  const result = await rbac.roleConfigBatchRequestAndApprove(signed, {
    from: desk.broadcaster.address,
    gas: 5_200_000n, // measured 4.49M on a Base Sepolia fork
  });
  const receipt = await result.wait();
  assertCompleted(innerOutcomes(desk, account, receipt), "role config batch");
  return result.hash;
}

/** Lock 2: register the desk's selectors and whitelist their targets. */
export function guardActions(desk: Desk, tradeGuard: Address, tokens: Address[]): GuardConfigAction[] {
  const defs = definitionAddresses(desk).guard;
  const register = (fn: DeskFunction): GuardConfigAction => ({
    actionType: GuardConfigActionType.REGISTER_FUNCTION,
    data: encodeRegisterFunction(desk.client, defs, DESK_FUNCTIONS[fn].signature, DESK_FUNCTIONS[fn].operation, [
      ...DESK_FUNCTIONS[fn].actions,
    ]),
  });
  const whitelist = (fn: DeskFunction, target: Address): GuardConfigAction => ({
    actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
    data: encodeAddTargetToWhitelist(desk.client, defs, selectorOf(fn), target),
  });
  return [
    register("swap"),
    register("swapLarge"),
    register("approve"),
    whitelist("swap", tradeGuard),
    whitelist("swapLarge", tradeGuard),
    ...tokens.map((token) => whitelist("approve", token)),
  ];
}

/** Lock 3: create the trader role, add the agent, and grant every step. */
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

/** Probes the flows the desk relies on; throws with every missing row named. */
export async function assertDeskReady(desk: Desk, account: Address, tradeGuard: Address, tokens: Address[]) {
  const reader = guardReader(desk, account);
  const checks = [
    {
      selector: selectorOf("swap"),
      targets: [tradeGuard],
      roles: [
        { role: TRADER_ROLE, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE] },
        { role: EngineBlox.BROADCASTER_ROLE as Hex, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE] },
      ],
    },
    {
      selector: selectorOf("swapLarge"),
      targets: [tradeGuard],
      roles: [
        { role: TRADER_ROLE, actions: [TxAction.EXECUTE_TIME_DELAY_REQUEST] },
        { role: EngineBlox.OWNER_ROLE as Hex, actions: [TxAction.EXECUTE_TIME_DELAY_CANCEL, TxAction.SIGN_META_APPROVE] },
      ],
    },
    {
      selector: selectorOf("approve"),
      targets: tokens,
      roles: [
        { role: EngineBlox.OWNER_ROLE as Hex, actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE] },
        { role: EngineBlox.BROADCASTER_ROLE as Hex, actions: [TxAction.EXECUTE_META_REQUEST_AND_APPROVE] },
      ],
    },
  ];
  for (const check of checks) {
    const readiness = await flowReadiness(reader, { ...check, accountAddress: account });
    if (!readiness.open) throw new Error(`flow ${check.selector} not ready:\n${formatFlowReadiness(readiness)}`);
  }
}

// ============ Broadcaster rotation ============

/** Owner requests the swap on-chain, then approves it with a signature the current broadcaster submits. */
export async function rotateBroadcaster(desk: Desk, account: Address, next: Address) {
  const asOwner = new SecureOwnable(desk.client, desk.owner.wallet, account, desk.chain);
  const request = await asOwner.updateBroadcasterRequest(next, desk.broadcaster.address, { from: desk.owner.address });
  const requestReceipt = await request.wait();
  const [txId] = txIdsFromReceipt(account, requestReceipt);
  if (txId === undefined) throw new Error(`broadcaster update request ${request.hash}: no txId`);
  const signed = await signExistingMetaTx(
    desk,
    account,
    desk.owner,
    txId,
    SO_SEL.UPDATE_BROADCASTER_APPROVE_META_SELECTOR as Hex,
    TxAction.SIGN_META_APPROVE,
  );
  const asBroadcaster = new SecureOwnable(desk.client, desk.broadcaster.wallet, account, desk.chain);
  const approval = await asBroadcaster.updateBroadcasterApprovalWithMetaTx(signed, {
    from: desk.broadcaster.address,
    gas: 400_000n, // measured 0.30M on a Base Sepolia fork
  });
  const receipt = await approval.wait();
  assertCompleted(innerOutcomes(desk, account, receipt), "broadcaster update");
  return { request: request.hash, approval: approval.hash };
}
