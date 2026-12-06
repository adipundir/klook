import { maxUint256, type Address, type Hex } from "viem";
import {
  chainlinkFeedAbi,
  mockErc20Abi,
  positionManagerAbi,
  quoterV2Abi,
  swapRouter02Abi,
  uniswapV3FactoryAbi,
  uniswapV3PoolAbi,
} from "../abis";
import type { TokenInfo } from "../deployments";
import type { Actor, Desk } from "./context";

export const POOL_FEE = 500;
const TICK_SPACING = 10;
const Q192 = 2n ** 192n;

function sqrtBig(value: bigint): bigint {
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

/** Chainlink ETH/USD answer with 8 decimals and its age in seconds. */
export async function oracleEthUsd(desk: Desk): Promise<{ price8: bigint; updatedAt: bigint }> {
  const [, answer, , updatedAt] = await desk.client.readContract({
    address: desk.network.chainlinkEthUsd,
    abi: chainlinkFeedAbi,
    functionName: "latestRoundData",
  });
  if (answer <= 0n) throw new Error(`Chainlink ETH/USD returned ${answer}`);
  return { price8: answer, updatedAt };
}

/**
 * sqrtPriceX96 for the eth/usd pool at an ETH price with 8 decimals, respecting token order and decimals.
 * raw price (token1 per token0) = ethUsd8 * 10^decUsd / (10^8 * 10^decEth) when token0 is ETH.
 */
export function sqrtPriceX96For(eth: TokenInfo, usd: TokenInfo, ethUsd8: bigint): bigint {
  const num = ethUsd8 * 10n ** BigInt(usd.decimals);
  const den = 10n ** 8n * 10n ** BigInt(eth.decimals);
  const ethIsToken0 = BigInt(eth.address) < BigInt(usd.address);
  return ethIsToken0 ? sqrtBig((num * Q192) / den) : sqrtBig((den * Q192) / num);
}

/** ETH price in USD (8 decimals) implied by a pool sqrtPriceX96. */
export function ethUsd8FromSqrtPrice(eth: TokenInfo, usd: TokenInfo, sqrtPriceX96: bigint): bigint {
  const ethIsToken0 = BigInt(eth.address) < BigInt(usd.address);
  const ratioQ192 = sqrtPriceX96 * sqrtPriceX96; // token1 per token0, raw, scaled by 2^192
  const scale = 10n ** 8n * 10n ** BigInt(eth.decimals);
  const usdScale = 10n ** BigInt(usd.decimals);
  return ethIsToken0 ? (ratioQ192 * scale) / (Q192 * usdScale) : (Q192 * scale) / (ratioQ192 * usdScale);
}

export async function poolState(desk: Desk, pool: Address) {
  const [sqrtPriceX96, tick] = await desk.client.readContract({ address: pool, abi: uniswapV3PoolAbi, functionName: "slot0" });
  return { sqrtPriceX96, tick };
}

async function send(desk: Desk, actor: Actor, request: Parameters<Desk["client"]["simulateContract"]>[0]): Promise<Hex> {
  const { request: prepared } = await desk.client.simulateContract({ ...request, account: actor.account });
  const hash = await actor.wallet.writeContract(prepared);
  const receipt = await desk.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`tx ${hash} reverted`);
  return hash;
}

export async function mintTokens(desk: Desk, actor: Actor, token: TokenInfo, to: Address, amount: bigint): Promise<Hex> {
  return send(desk, actor, { address: token.address, abi: mockErc20Abi, functionName: "mint", args: [to, amount] });
}

async function ensureAllowance(desk: Desk, actor: Actor, token: Address, spender: Address): Promise<void> {
  const allowance = await desk.client.readContract({
    address: token,
    abi: mockErc20Abi,
    functionName: "allowance",
    args: [actor.address, spender],
  });
  if (allowance < maxUint256 / 2n) {
    await send(desk, actor, { address: token, abi: mockErc20Abi, functionName: "approve", args: [spender, maxUint256] });
  }
}

/** Creates the eth/usd pool at the Chainlink price and adds deep liquidity around it (mock tokens, so depth is free). */
export async function createPool(
  desk: Desk,
  eth: TokenInfo,
  usd: TokenInfo,
): Promise<{ pool: Address; txs: Record<string, Hex> }> {
  const { uniswap } = desk.network;
  const owner = desk.funder;
  const { price8 } = await oracleEthUsd(desk);
  const sqrtPriceX96 = sqrtPriceX96For(eth, usd, price8);
  const [token0, token1] = BigInt(eth.address) < BigInt(usd.address) ? [eth, usd] : [usd, eth];
  const txs: Record<string, Hex> = {};

  txs.createPool = await send(desk, owner, {
    address: uniswap.positionManager,
    abi: positionManagerAbi,
    functionName: "createAndInitializePoolIfNecessary",
    args: [token0.address, token1.address, POOL_FEE, sqrtPriceX96],
  });
  const pool = await desk.client.readContract({
    address: uniswap.factory,
    abi: uniswapV3FactoryAbi,
    functionName: "getPool",
    args: [token0.address, token1.address, POOL_FEE],
  });

  // ~±22% around the oracle price; 500 ETH of depth makes demo-sized trades move price by basis points.
  const { tick } = await poolState(desk, pool);
  const width = 2000;
  const tickLower = Math.floor((tick - width) / TICK_SPACING) * TICK_SPACING;
  const tickUpper = Math.ceil((tick + width) / TICK_SPACING) * TICK_SPACING;
  const ethAmount = 500n * 10n ** BigInt(eth.decimals);
  const usdAmount = (ethAmount * price8 * 10n ** BigInt(usd.decimals)) / (10n ** 8n * 10n ** BigInt(eth.decimals));
  txs.mintEthForPool = await mintTokens(desk, owner, eth, owner.address, ethAmount * 2n);
  txs.mintUsdForPool = await mintTokens(desk, owner, usd, owner.address, usdAmount * 2n);
  await ensureAllowance(desk, owner, eth.address, uniswap.positionManager);
  await ensureAllowance(desk, owner, usd.address, uniswap.positionManager);
  const [amount0Desired, amount1Desired] = token0 === eth ? [ethAmount, usdAmount] : [usdAmount, ethAmount];
  const block = await desk.client.getBlock();
  txs.addLiquidity = await send(desk, owner, {
    address: uniswap.positionManager,
    abi: positionManagerAbi,
    functionName: "mint",
    args: [
      {
        token0: token0.address,
        token1: token1.address,
        fee: POOL_FEE,
        tickLower,
        tickUpper,
        amount0Desired,
        amount1Desired,
        amount0Min: 0n,
        amount1Min: 0n,
        recipient: owner.address,
        deadline: block.timestamp + 900n,
      },
    ],
  });
  return { pool, txs };
}

/**
 * Testnet stand-in for arbitrage: nobody arbs a mock pool, so the funder (who can mint both tokens)
 * swaps it back to the Chainlink price with a price limit. Returns null when already within tolerance.
 */
export async function syncPoolToOracle(
  desk: Desk,
  pool: Address,
  eth: TokenInfo,
  usd: TokenInfo,
  toleranceBps = 20n,
): Promise<{ hash: Hex; fromUsd8: bigint; toUsd8: bigint } | null> {
  const { price8 } = await oracleEthUsd(desk);
  const { sqrtPriceX96 } = await poolState(desk, pool);
  const poolUsd8 = ethUsd8FromSqrtPrice(eth, usd, sqrtPriceX96);
  const deviation = poolUsd8 > price8 ? poolUsd8 - price8 : price8 - poolUsd8;
  if (deviation * 10_000n <= price8 * toleranceBps) return null;

  const owner = desk.funder;
  const buyEth = poolUsd8 < price8; // pool ETH too cheap: buy ETH with USD to push it up
  const [tokenIn, tokenOut] = buyEth ? [usd, eth] : [eth, usd];
  const amountIn = buyEth ? 10_000_000n * 10n ** BigInt(usd.decimals) : 10_000n * 10n ** BigInt(eth.decimals);
  await mintTokens(desk, owner, tokenIn, owner.address, amountIn);
  await ensureAllowance(desk, owner, tokenIn.address, desk.network.uniswap.swapRouter02);
  const hash = await send(desk, owner, {
    address: desk.network.uniswap.swapRouter02,
    abi: swapRouter02Abi,
    functionName: "exactInputSingle",
    args: [
      {
        tokenIn: tokenIn.address,
        tokenOut: tokenOut.address,
        fee: POOL_FEE,
        recipient: owner.address,
        amountIn,
        amountOutMinimum: 0n,
        sqrtPriceLimitX96: sqrtPriceX96For(eth, usd, price8),
      },
    ],
  });
  const after = ethUsd8FromSqrtPrice(eth, usd, (await poolState(desk, pool)).sqrtPriceX96);
  return { hash, fromUsd8: poolUsd8, toUsd8: after };
}

export async function quoteExactIn(desk: Desk, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<bigint> {
  const { result } = await desk.client.simulateContract({
    address: desk.network.uniswap.quoterV2,
    abi: quoterV2Abi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn, fee: POOL_FEE, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}
