/**
 * The Uniswap API route end to end, against real liquidity, on a local fork of Base mainnet: `npm run fork:base` in one
 * terminal, then `npm run uniswap:check` (needs UNISWAP_API_KEY in .env.desk or the environment).
 *
 * The Trading API builds router-funded routes (`swapSource: UNIVERSAL_ROUTER`) for a WETH sale and a USDC purchase. A
 * fresh TradeGuard pays each input into the Universal Router, runs the API's calldata in the same call and checks the
 * outcome against Chainlink ETH/USD. A route that pays someone else must revert. Nothing touches mainnet: the account
 * is anvil's test account and every transaction lands on the fork.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  formatUnits,
  http,
  keccak256,
  maxUint256,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseEventLogs,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { tradeGuardAbi } from "../lib/abis";
import { revertReason } from "../lib/desk/trade";
import { uniswapRoute } from "../lib/desk/uniswap-api";

const RPC = process.env.BASE_FORK_RPC ?? "http://127.0.0.1:8546";
const WETH: Address = "0x4200000000000000000000000000000000000006";
const USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SWAP_ROUTER_02: Address = "0x2626664c2603336E57B271c5C0b26F421741e481";
/** The router the Trading API targets on Base (developers.uniswap.org supported chains). */
const UNIVERSAL_ROUTER: Address = "0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40";
const CHAINLINK_ETH_USD: Address = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";
/** anvil's first test account: only ever used on the fork. */
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const ATTACKER: Address = "0x000000000000000000000000000000000000dEaD";

const wethAbi = parseAbi(["function deposit() payable"]);
const client = createPublicClient({ chain: base, transport: http(RPC) });
const wallet = createWalletClient({ account, chain: base, transport: http(RPC) });

let checks = 0;
function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(`FAILED: ${what}`);
  checks++;
  console.log(`  ✓ ${what}`);
}

async function send(to: Address, data: Hex, value = 0n) {
  const hash = await wallet.sendTransaction({ to, data, value });
  return client.waitForTransactionReceipt({ hash });
}

async function deployTradeGuard(): Promise<Address> {
  const artifact = JSON.parse(readFileSync(path.join("contracts", "out", "TradeGuard.sol", "TradeGuard.json"), "utf8"));
  const hash = await wallet.deployContract({
    abi: artifact.abi as Abi,
    bytecode: artifact.bytecode.object as Hex,
    args: [
      account.address,
      SWAP_ROUTER_02,
      UNIVERSAL_ROUTER,
      { routineCapUsd: 25n * 10n ** 8n, largeCapUsd: 500n * 10n ** 8n, dailyCapUsd: 100n * 10n ** 8n, maxSlippageBps: 100, maxOracleAge: 3600 },
      [
        { token: USDC, feed: "0x0000000000000000000000000000000000000000" },
        { token: WETH, feed: CHAINLINK_ETH_USD },
      ],
      [500],
    ],
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error("TradeGuard deploy: no address");
  return receipt.contractAddress;
}

const balance = (token: Address, owner: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });

async function routedTrade(guard: Address, side: "sell" | "buy", tokenIn: Address, tokenOut: Address, amountIn: bigint, decimalsOut: number) {
  const route = await uniswapRoute({ chainId: base.id, tokenIn, tokenOut, amountIn, swapper: account.address, slippageBps: 50 });
  console.log(`  API route ${route.label}, request ${route.requestId}, quoted ${formatUnits(route.quotedOut, decimalsOut)}`);
  expect(route.to.toLowerCase() === UNIVERSAL_ROUTER.toLowerCase(), `${side}: the API's calldata targets the Universal Router TradeGuard pays`);
  const [, , floorOut] = await client.readContract({ address: guard, abi: tradeGuardAbi, functionName: "quote", args: [tokenIn, tokenOut, amountIn] });
  const before = await balance(tokenOut, account.address);
  const minOut = (route.quotedOut * 9950n) / 10000n;
  const intentHash = keccak256(stringToHex(`uniswap-check:${side}`));
  const receipt = await send(
    guard,
    encodeFunctionData({
      abi: tradeGuardAbi,
      functionName: "swapRouted",
      args: [tokenIn, tokenOut, amountIn, minOut, intentHash, route.commands, route.inputs, route.deadline],
    }),
  );
  const [event] = parseEventLogs({ abi: tradeGuardAbi, logs: receipt.logs, eventName: "TradeExecuted" });
  const received = (await balance(tokenOut, account.address)) - before;
  expect(
    receipt.status === "success" && event !== undefined && event.args.amountOut === received && received >= floorOut,
    `${side}: ${formatUnits(received, decimalsOut)} out, at or above the Chainlink floor ${formatUnits(floorOut, decimalsOut)} (tx ${receipt.transactionHash})`,
  );
}

async function main() {
  console.log(`Base mainnet fork at ${RPC}, block ${await client.getBlockNumber()}`);
  const guard = await deployTradeGuard();
  console.log(`TradeGuard ${guard} (routine cap $25, oracle floor 1% under Chainlink)`);
  await send(WETH, encodeFunctionData({ abi: wethAbi, functionName: "deposit" }), parseEther("0.05"));
  for (const token of [WETH, USDC]) {
    await send(token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [guard, maxUint256] }));
  }

  console.log("sell 0.01 WETH along the API's route");
  await routedTrade(guard, "sell", WETH, USDC, parseEther("0.01"), 6);
  console.log("buy with 10 USDC along the API's route");
  await routedTrade(guard, "buy", USDC, WETH, 10_000_000n, 18);

  console.log("a route that pays someone else");
  const amountIn = parseEther("0.005");
  const path = encodePacked(["address", "uint24", "address"], [WETH, 500, USDC]);
  const input = encodeAbiParameters(
    parseAbiParameters("address recipient, uint256 amountIn, uint256 amountOutMin, bytes path, bool payerIsUser, uint256[] minHopPriceX36"),
    [ATTACKER, 1n << 255n, 0n, path, false, []],
  );
  const { timestamp } = await client.getBlock();
  let reason = "no revert";
  try {
    await client.call({
      account: account.address,
      to: guard,
      data: encodeFunctionData({
        abi: tradeGuardAbi,
        functionName: "swapRouted",
        args: [WETH, USDC, amountIn, 0n, keccak256(stringToHex("uniswap-check:bad-route")), "0x00", [input], timestamp + 600n],
      }),
    });
  } catch (error) {
    reason = revertReason(error);
  }
  expect(reason.startsWith("InsufficientOutput(0,"), `a route paying ${ATTACKER} reverts: TradeGuard ${reason}`);
  console.log(`\nall ${checks} checks passed on the Base mainnet fork`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
