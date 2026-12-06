// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice Uniswap SwapRouter02 (no deadline field).
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Uniswap Universal Router.
interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @title TradeGuard — the policy adapter a governed account trades through
/// @notice Only `account` may call. Pulls `amountIn` from the account and swaps on Uniswap with the
///         output paid to the account, enforcing an asset allowlist, per-trade caps, a UTC-day budget
///         for routine trades and a Chainlink-derived minimum output. Two routes: SwapRouter02's
///         `exactInputSingle` on an allowlisted fee tier, or a Universal Router route built off-chain
///         (the Uniswap API), checked by its outcome. USD values use 8 decimals (1e8 = $1).
contract TradeGuard is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    struct Limits {
        uint256 routineCapUsd;
        uint256 largeCapUsd;
        uint256 dailyCapUsd;
        uint16 maxSlippageBps;
        uint32 maxOracleAge;
    }

    struct AssetConfig {
        address token;
        address feed;
    }

    struct Asset {
        bool allowed;
        address feed; // address(0): pegged at exactly $1
        uint8 decimals;
    }

    uint256 private constant USD_ONE = 1e8;
    uint256 private constant BPS = 10_000;

    address public immutable account;
    address public immutable router;
    address public immutable universalRouter;

    Limits private _limits;
    mapping(address token => Asset) public assets;
    mapping(uint24 fee => bool) public feeTierAllowed;
    EnumerableSet.AddressSet private _allowed;

    uint256 private _spentDay;
    uint256 private _spentUsd;

    event TradeExecuted(
        bytes32 indexed intentHash,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 notionalUsd,
        bool large
    );
    event LimitsUpdated(
        uint256 routineCapUsd, uint256 largeCapUsd, uint256 dailyCapUsd, uint16 maxSlippageBps, uint32 maxOracleAge
    );
    event AssetUpdated(address indexed token, bool allowed, address feed);
    event FeeTierUpdated(uint24 fee, bool allowed);

    error NotAccount(address caller);
    error AssetNotAllowed(address token);
    error SameAsset();
    error FeeTierNotAllowed(uint24 fee);
    error ZeroAmount();
    error TradeTooLarge(uint256 notionalUsd, uint256 capUsd);
    error DailyCapExceeded(uint256 wouldSpendUsd, uint256 capUsd);
    error StaleOracle(address feed, uint256 updatedAt);
    error BadOracleAnswer(address feed, int256 answer);
    error RouteLeftInput(uint256 leftover);
    error InsufficientOutput(uint256 amountOut, uint256 minAmountOut);

    modifier onlyAccount() {
        if (msg.sender != account) revert NotAccount(msg.sender);
        _;
    }

    constructor(
        address account_,
        address router_,
        address universalRouter_,
        Limits memory limits_,
        AssetConfig[] memory assets_,
        uint24[] memory feeTiers_
    ) {
        account = account_;
        router = router_;
        universalRouter = universalRouter_;
        _setLimits(limits_);
        for (uint256 i; i < assets_.length; ++i) {
            _setAsset(assets_[i].token, true, assets_[i].feed);
        }
        for (uint256 i; i < feeTiers_.length; ++i) {
            _setFeeTier(feeTiers_[i], true);
        }
    }

    // ---------------------------------------------------------------- trading

    /// @notice A routine trade: within the per-trade routine cap and the daily budget.
    function swap(
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes32 intentHash
    ) external onlyAccount nonReentrant returns (uint256 amountOut) {
        (uint256 notionalUsd, uint256 floorOut) = _check(tokenIn, tokenOut, fee, amountIn);
        _spendRoutine(notionalUsd);
        amountOut = _execute(tokenIn, tokenOut, fee, amountIn, Math.max(minAmountOut, floorOut));
        emit TradeExecuted(intentHash, tokenIn, tokenOut, amountIn, amountOut, notionalUsd, false);
    }

    /// @notice A routine trade along a Universal Router route built off-chain, such as a Uniswap API
    ///         quote with `swapSource: UNIVERSAL_ROUTER`. `amountIn` goes straight to the router, which
    ///         swaps its own balance per `commands`. The route is not trusted: the router must not end
    ///         up holding more `tokenIn` than before, and the account must receive at least the oracle
    ///         floor (and `minAmountOut`) of `tokenOut`, or the trade reverts.
    function swapRouted(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes32 intentHash,
        bytes calldata commands,
        bytes[] calldata inputs,
        uint256 deadline
    ) external onlyAccount nonReentrant returns (uint256 amountOut) {
        (uint256 notionalUsd, uint256 floorOut) = _checkAssets(tokenIn, tokenOut, amountIn);
        _spendRoutine(notionalUsd);
        uint256 minOut = Math.max(minAmountOut, floorOut);
        uint256 routerInBefore = IERC20(tokenIn).balanceOf(universalRouter);
        uint256 outBefore = IERC20(tokenOut).balanceOf(account);
        IERC20(tokenIn).safeTransferFrom(account, universalRouter, amountIn);
        IUniversalRouter(universalRouter).execute(commands, inputs, deadline);
        uint256 routerInAfter = IERC20(tokenIn).balanceOf(universalRouter);
        if (routerInAfter > routerInBefore) revert RouteLeftInput(routerInAfter - routerInBefore);
        amountOut = IERC20(tokenOut).balanceOf(account) - outBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        emit TradeExecuted(intentHash, tokenIn, tokenOut, amountIn, amountOut, notionalUsd, false);
    }

    /// @notice A large trade: within the large cap; human-approved, so it does not consume
    ///         the daily budget.
    function swapLarge(
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        uint256 minAmountOut,
        bytes32 intentHash
    ) external onlyAccount nonReentrant returns (uint256 amountOut) {
        (uint256 notionalUsd, uint256 floorOut) = _check(tokenIn, tokenOut, fee, amountIn);
        uint256 cap = _limits.largeCapUsd;
        if (notionalUsd > cap) revert TradeTooLarge(notionalUsd, cap);
        amountOut = _execute(tokenIn, tokenOut, fee, amountIn, Math.max(minAmountOut, floorOut));
        emit TradeExecuted(intentHash, tokenIn, tokenOut, amountIn, amountOut, notionalUsd, true);
    }

    // ---------------------------------------------------------------- configuration

    function setLimits(Limits calldata limits_) external onlyAccount {
        _setLimits(limits_);
    }

    function setAsset(address token, bool allowed, address feed) external onlyAccount {
        _setAsset(token, allowed, feed);
    }

    function setFeeTier(uint24 fee, bool allowed) external onlyAccount {
        _setFeeTier(fee, allowed);
    }

    // ---------------------------------------------------------------- views

    function limits()
        external
        view
        returns (uint256 routineCapUsd, uint256 largeCapUsd, uint256 dailyCapUsd, uint16 maxSlippageBps, uint32 maxOracleAge)
    {
        Limits memory l = _limits;
        return (l.routineCapUsd, l.largeCapUsd, l.dailyCapUsd, l.maxSlippageBps, l.maxOracleAge);
    }

    /// @notice The tokens currently allowed.
    function allowedAssets() external view returns (address[] memory) {
        return _allowed.values();
    }

    /// @notice USD spent by routine trades in the current UTC day.
    function spentTodayUsd() public view returns (uint256) {
        return block.timestamp / 1 days == _spentDay ? _spentUsd : 0;
    }

    function remainingDailyUsd() external view returns (uint256) {
        uint256 spent = spentTodayUsd();
        uint256 cap = _limits.dailyCapUsd;
        return spent >= cap ? 0 : cap - spent;
    }

    /// @notice Price of an allowed token in USD (8 decimals); `updatedAt` is now for $1 assets.
    function priceUsd(address token) external view returns (uint256 price8, uint256 updatedAt) {
        Asset memory a = assets[token];
        if (!a.allowed) revert AssetNotAllowed(token);
        return _price(a.feed, _limits.maxOracleAge);
    }

    /// @notice USD notional, oracle-fair output and the oracle floor the guard would enforce.
    function quote(address tokenIn, address tokenOut, uint256 amountIn)
        external
        view
        returns (uint256 notionalUsd, uint256 fairOut, uint256 floorOut)
    {
        Asset memory aIn = assets[tokenIn];
        if (!aIn.allowed) revert AssetNotAllowed(tokenIn);
        Asset memory aOut = assets[tokenOut];
        if (!aOut.allowed) revert AssetNotAllowed(tokenOut);
        return _quote(aIn, aOut, amountIn);
    }

    // ---------------------------------------------------------------- internals

    function _check(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn)
        private
        view
        returns (uint256 notionalUsd, uint256 floorOut)
    {
        if (!feeTierAllowed[fee]) revert FeeTierNotAllowed(fee);
        return _checkAssets(tokenIn, tokenOut, amountIn);
    }

    function _checkAssets(address tokenIn, address tokenOut, uint256 amountIn)
        private
        view
        returns (uint256 notionalUsd, uint256 floorOut)
    {
        if (amountIn == 0) revert ZeroAmount();
        if (tokenIn == tokenOut) revert SameAsset();
        Asset memory aIn = assets[tokenIn];
        if (!aIn.allowed) revert AssetNotAllowed(tokenIn);
        Asset memory aOut = assets[tokenOut];
        if (!aOut.allowed) revert AssetNotAllowed(tokenOut);
        (notionalUsd,, floorOut) = _quote(aIn, aOut, amountIn);
    }

    /// @dev Routine trades must fit the routine cap and what is left of today's budget.
    function _spendRoutine(uint256 notionalUsd) private {
        Limits memory l = _limits;
        if (notionalUsd > l.routineCapUsd) revert TradeTooLarge(notionalUsd, l.routineCapUsd);
        uint256 day = block.timestamp / 1 days;
        uint256 spent = day == _spentDay ? _spentUsd : 0;
        uint256 wouldSpend = spent + notionalUsd;
        if (wouldSpend > l.dailyCapUsd) revert DailyCapExceeded(wouldSpend, l.dailyCapUsd);
        _spentDay = day;
        _spentUsd = wouldSpend;
    }

    function _quote(Asset memory aIn, Asset memory aOut, uint256 amountIn)
        private
        view
        returns (uint256 notionalUsd, uint256 fairOut, uint256 floorOut)
    {
        Limits memory l = _limits;
        (uint256 priceIn,) = _price(aIn.feed, l.maxOracleAge);
        (uint256 priceOut,) = _price(aOut.feed, l.maxOracleAge);
        uint256 unitIn = 10 ** aIn.decimals;
        notionalUsd = Math.mulDiv(amountIn, priceIn, unitIn);
        fairOut = Math.mulDiv(amountIn, priceIn * 10 ** aOut.decimals, priceOut * unitIn);
        floorOut = Math.mulDiv(fairOut, BPS - l.maxSlippageBps, BPS);
    }

    function _price(address feed, uint32 maxAge) private view returns (uint256 price8, uint256 updatedAt) {
        if (feed == address(0)) return (USD_ONE, block.timestamp);
        int256 answer;
        (, answer,, updatedAt,) = IAggregatorV3(feed).latestRoundData();
        if (answer <= 0) revert BadOracleAnswer(feed, answer);
        if (updatedAt == 0 || block.timestamp - updatedAt > maxAge) revert StaleOracle(feed, updatedAt);
        uint8 d = IAggregatorV3(feed).decimals();
        price8 = uint256(answer);
        if (d < 8) price8 *= 10 ** (8 - d);
        else if (d > 8) price8 /= 10 ** (d - 8);
    }

    function _execute(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 amountOutMinimum)
        private
        returns (uint256)
    {
        IERC20(tokenIn).safeTransferFrom(account, address(this), amountIn);
        IERC20(tokenIn).forceApprove(router, amountIn);
        return ISwapRouter02(router).exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: fee,
                recipient: account,
                amountIn: amountIn,
                amountOutMinimum: amountOutMinimum,
                sqrtPriceLimitX96: 0
            })
        );
    }

    function _setLimits(Limits memory l) private {
        _limits = l;
        emit LimitsUpdated(l.routineCapUsd, l.largeCapUsd, l.dailyCapUsd, l.maxSlippageBps, l.maxOracleAge);
    }

    function _setAsset(address token, bool allowed, address feed) private {
        Asset storage a = assets[token];
        a.allowed = allowed;
        a.feed = feed;
        if (allowed) {
            a.decimals = IERC20Metadata(token).decimals();
            _allowed.add(token);
        } else {
            _allowed.remove(token);
        }
        emit AssetUpdated(token, allowed, feed);
    }

    function _setFeeTier(uint24 fee, bool allowed) private {
        feeTierAllowed[fee] = allowed;
        emit FeeTierUpdated(fee, allowed);
    }
}
