import { erc20Abi, parseAbi } from "viem";

/** Policy adapter the governed account calls; see contracts/src/TradeGuard.sol. USD values use 8 decimals. */
export const tradeGuardAbi = parseAbi([
  "struct Limits { uint256 routineCapUsd; uint256 largeCapUsd; uint256 dailyCapUsd; uint16 maxSlippageBps; uint32 maxOracleAge; }",
  "struct AssetConfig { address token; address feed; }",
  "constructor(address account_, address router_, address universalRouter_, Limits limits_, AssetConfig[] assets_, uint24[] feeTiers_)",
  "function account() view returns (address)",
  "function router() view returns (address)",
  "function universalRouter() view returns (address)",
  "function swap(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash) returns (uint256 amountOut)",
  "function swapLarge(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash) returns (uint256 amountOut)",
  "function swapRouted(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash, bytes commands, bytes[] inputs, uint256 deadline) returns (uint256 amountOut)",
  "function setLimits(Limits limits_)",
  "function setAsset(address token, bool allowed, address feed)",
  "function setFeeTier(uint24 fee, bool allowed)",
  "function limits() view returns (uint256 routineCapUsd, uint256 largeCapUsd, uint256 dailyCapUsd, uint16 maxSlippageBps, uint32 maxOracleAge)",
  "function assets(address token) view returns (bool allowed, address feed, uint8 decimals)",
  "function allowedAssets() view returns (address[])",
  "function feeTierAllowed(uint24 fee) view returns (bool)",
  "function spentTodayUsd() view returns (uint256)",
  "function remainingDailyUsd() view returns (uint256)",
  "function priceUsd(address token) view returns (uint256 price8, uint256 updatedAt)",
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256 notionalUsd, uint256 fairOut, uint256 floorOut)",
  "event TradeExecuted(bytes32 indexed intentHash, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 notionalUsd, bool large)",
  "event LimitsUpdated(uint256 routineCapUsd, uint256 largeCapUsd, uint256 dailyCapUsd, uint16 maxSlippageBps, uint32 maxOracleAge)",
  "event AssetUpdated(address indexed token, bool allowed, address feed)",
  "event FeeTierUpdated(uint24 fee, bool allowed)",
  "error NotAccount(address caller)",
  "error AssetNotAllowed(address token)",
  "error SameAsset()",
  "error FeeTierNotAllowed(uint24 fee)",
  "error ZeroAmount()",
  "error TradeTooLarge(uint256 notionalUsd, uint256 capUsd)",
  "error DailyCapExceeded(uint256 wouldSpendUsd, uint256 capUsd)",
  "error StaleOracle(address feed, uint256 updatedAt)",
  "error BadOracleAnswer(address feed, int256 answer)",
  "error RouteLeftInput(uint256 leftover)",
  "error InsufficientOutput(uint256 amountOut, uint256 minAmountOut)",
]);

/** The account's only broadcaster after setup: forwards a call only with a valid ML-DSA-44 signature. */
export const pqGateAbi = parseAbi([
  "constructor(address account_, address verifier_, bytes publicKey_, bytes4[] allowedSelectors_)",
  "function account() view returns (address)",
  "function verifier() view returns (address)",
  "function publicKey() view returns (bytes)",
  "function publicKeyHash() view returns (bytes32)",
  "function nonce() view returns (uint256)",
  "function isSelectorAllowed(bytes4 selector) view returns (bool)",
  "function digest(bytes accountCall) view returns (bytes32)",
  "function submit(bytes accountCall, bytes signature) returns (bytes result)",
  "event Submitted(uint256 indexed nonce, bytes4 indexed selector, bytes32 callHash, address relayer)",
  "error BadSignature()",
  "error SelectorNotAllowed(bytes4 selector)",
  "error InvalidCall()",
]);

/** Testnet tokens: plain ERC-20 with an open mint. */
export const mockErc20Abi = [...erc20Abi, ...parseAbi(["function mint(address to, uint256 amount)"])] as const;

export const chainlinkFeedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export const swapRouter02Abi = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
]);

/** Uniswap Universal Router: the routed path's calldata is `execute(commands, inputs, deadline)`. */
export const universalRouterAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
  "error TransactionDeadlinePassed()",
  "error V3TooLittleReceived()",
  "error V2TooLittleReceived()",
  "error InsufficientToken()",
  "error InsufficientBalance()",
  "error SliceOutOfBounds()",
]);

export const quoterV2Abi = parseAbi([
  "struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export const uniswapV3FactoryAbi = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
]);

export const uniswapV3PoolAbi = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

export const positionManagerAbi = parseAbi([
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
