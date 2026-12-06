import { EngineBlox, TxAction } from "@bloxchain/sdk";
import { keccak256, toBytes, toFunctionSelector, type Hex } from "viem";

/** Built-in BasicAccount schema `transfer(address,uint256)`; time-delay actions only. Withdrawals use it. */
export const ERC20_TRANSFER_SELECTOR = EngineBlox.ERC20_TRANSFER_SELECTOR as Hex;
export const ERC20_TRANSFER_OPERATION = keccak256(toBytes("ERC20_TRANSFER"));

/**
 * The TradeGuard and token functions a desk registers on its Bloxchain account. Kept free of CLI dependencies so
 * the site's lookup can name the same selectors.
 */
export const DESK_FUNCTIONS = {
  swap: {
    signature: "swap(address,address,uint24,uint256,uint256,bytes32)",
    operation: "KLOOK_SWAP",
    actions: [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE],
  },
  /** Routine trade along a Universal Router route the Uniswap API built; TradeGuard checks the outcome. */
  swapRouted: {
    signature: "swapRouted(address,address,uint256,uint256,bytes32,bytes,bytes[],uint256)",
    operation: "KLOOK_SWAP_ROUTED",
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
