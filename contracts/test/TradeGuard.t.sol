// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {TradeGuard, ISwapRouter02, IAggregatorV3} from "../src/TradeGuard.sol";
import {MockERC20} from "../src/MockERC20.sol";

interface INonfungiblePositionManager {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        payable
        returns (address pool);

    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// Fork tests against the real Uniswap v3 deployment and Chainlink ETH/USD feed on Base Sepolia.
contract TradeGuardForkTest is Test {
    address constant ROUTER = 0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4;
    address constant UNIVERSAL_ROUTER = 0x8702463e73f74d0b6765aBceb314Ef07aCb92650;
    address constant QUOTER = 0xC5290058841028F1614F3A6F0F5816cAd0df5E27;
    address constant POSITION_MANAGER = 0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2;
    address constant ETH_USD = 0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1;
    uint24 constant FEE = 500;
    int24 constant MAX_TICK = 887270; // largest multiple of the fee-500 tick spacing (10)

    uint256 constant ROUTINE_CAP = 100e8;
    uint256 constant LARGE_CAP = 5_000e8;
    uint256 constant DAILY_CAP = 250e8;
    uint16 constant SLIPPAGE_BPS = 100;
    uint32 constant MAX_ORACLE_AGE = 1 hours;

    TradeGuard guard;
    MockERC20 usdc;
    MockERC20 weth;
    address account = makeAddr("account");
    uint256 ethPrice8;

    event TradeExecuted(
        bytes32 indexed intentHash,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 notionalUsd,
        bool large
    );

    function setUp() public {
        vm.createSelectFork("https://sepolia.base.org");

        usdc = new MockERC20("klook USD Coin", "kUSDC", 6);
        weth = new MockERC20("klook Wrapped Ether", "kWETH", 18);
        (, int256 answer,,,) = IAggregatorV3(ETH_USD).latestRoundData();
        ethPrice8 = uint256(answer);

        _seedPool();

        TradeGuard.AssetConfig[] memory cfg = new TradeGuard.AssetConfig[](2);
        cfg[0] = TradeGuard.AssetConfig(address(usdc), address(0));
        cfg[1] = TradeGuard.AssetConfig(address(weth), ETH_USD);
        uint24[] memory tiers = new uint24[](1);
        tiers[0] = FEE;
        guard = new TradeGuard(
            account,
            ROUTER,
            UNIVERSAL_ROUTER,
            TradeGuard.Limits(ROUTINE_CAP, LARGE_CAP, DAILY_CAP, SLIPPAGE_BPS, MAX_ORACLE_AGE),
            cfg,
            tiers
        );

        usdc.mint(account, 1_000_000e6);
        weth.mint(account, 1_000e18);
        vm.startPrank(account);
        usdc.approve(address(guard), type(uint256).max);
        weth.approve(address(guard), type(uint256).max);
        vm.stopPrank();
    }

    /// Creates the fee-500 pool at the Chainlink price and adds full-range liquidity
    /// (~10,000 kWETH and the matching kUSDC).
    function _seedPool() internal {
        (address t0, address t1) = address(usdc) < address(weth)
            ? (address(usdc), address(weth))
            : (address(weth), address(usdc));
        // Raw kUSDC per raw kWETH = price8 * 1e6 / (1e8 * 1e18) = price8 / 1e20.
        uint256 priceX192 = t0 == address(weth)
            ? Math.mulDiv(ethPrice8, 1 << 192, 1e20)
            : Math.mulDiv(1e20, 1 << 192, ethPrice8);
        uint160 sqrtPriceX96 = uint160(Math.sqrt(priceX192));
        INonfungiblePositionManager(POSITION_MANAGER).createAndInitializePoolIfNecessary(t0, t1, FEE, sqrtPriceX96);

        uint256 wethAmt = 10_000e18;
        uint256 usdcAmt = wethAmt * ethPrice8 / 1e20;
        usdc.mint(address(this), usdcAmt * 2);
        weth.mint(address(this), wethAmt * 2);
        usdc.approve(POSITION_MANAGER, type(uint256).max);
        weth.approve(POSITION_MANAGER, type(uint256).max);
        (uint256 a0, uint256 a1) = t0 == address(usdc) ? (usdcAmt, wethAmt) : (wethAmt, usdcAmt);
        INonfungiblePositionManager(POSITION_MANAGER).mint(
            INonfungiblePositionManager.MintParams({
                token0: t0,
                token1: t1,
                fee: FEE,
                tickLower: -MAX_TICK,
                tickUpper: MAX_TICK,
                amount0Desired: a0,
                amount1Desired: a1,
                amount0Min: 0,
                amount1Min: 0,
                recipient: address(this),
                deadline: block.timestamp
            })
        );
    }

    /// kUSDC amount worth `usd8` (8-decimal USD).
    function _usdc(uint256 usd8) internal pure returns (uint256) {
        return usd8 / 100;
    }

    function _quote(address tokenIn, address tokenOut, uint256 amountIn) internal returns (uint256 amountOut) {
        (amountOut,,,) = IQuoterV2(QUOTER).quoteExactInputSingle(
            IQuoterV2.QuoteExactInputSingleParams(tokenIn, tokenOut, amountIn, FEE, 0)
        );
    }

    function _swap(address tokenIn, address tokenOut, uint256 amountIn) internal returns (uint256) {
        vm.prank(account);
        return guard.swap(tokenIn, tokenOut, FEE, amountIn, 0, bytes32(0));
    }

    /// Keeps the Chainlink feed fresh after a time warp (same answer, updated now).
    function _refreshOracle() internal {
        vm.mockCall(
            ETH_USD,
            abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector),
            abi.encode(uint80(1), int256(ethPrice8), block.timestamp, block.timestamp, uint80(1))
        );
    }

    // Universal Router 2.1 encoding, as the Uniswap API returns it with `swapSource: UNIVERSAL_ROUTER`: one
    // V3_SWAP_EXACT_IN command spending the router's own balance (payerIsUser = false), no per-hop price limits.
    bytes1 constant V3_SWAP_EXACT_IN = 0x00;
    uint256 constant CONTRACT_BALANCE = 1 << 255;

    function _route(address tokenIn, address tokenOut, address recipient, uint256 amount)
        internal
        pure
        returns (bytes memory commands, bytes[] memory inputs)
    {
        commands = abi.encodePacked(V3_SWAP_EXACT_IN);
        inputs = new bytes[](1);
        inputs[0] = abi.encode(
            recipient, amount, uint256(0), abi.encodePacked(tokenIn, FEE, tokenOut), false, new uint256[](0)
        );
    }

    function _swapRouted(address tokenIn, address tokenOut, uint256 amountIn, address recipient, uint256 routeAmount)
        internal
        returns (uint256)
    {
        (bytes memory commands, bytes[] memory inputs) = _route(tokenIn, tokenOut, recipient, routeAmount);
        vm.prank(account);
        return guard.swapRouted(tokenIn, tokenOut, amountIn, 0, keccak256("routed"), commands, inputs, block.timestamp);
    }

    // ---------------------------------------------------------------- happy paths

    function test_swap_landsOutputAtAccount() public {
        uint256 amountIn = _usdc(ROUTINE_CAP);
        bytes32 intent = keccak256("buy eth");
        uint256 expectedOut = _quote(address(usdc), address(weth), amountIn);
        (uint256 notional, uint256 fairOut, uint256 floorOut) = guard.quote(address(usdc), address(weth), amountIn);
        assertEq(notional, ROUTINE_CAP);
        assertEq(floorOut, fairOut * (10_000 - SLIPPAGE_BPS) / 10_000);
        assertGe(expectedOut, floorOut);

        uint256 wethBefore = weth.balanceOf(account);
        uint256 usdcBefore = usdc.balanceOf(account);
        vm.expectEmit(true, true, true, true, address(guard));
        emit TradeExecuted(intent, address(usdc), address(weth), amountIn, expectedOut, ROUTINE_CAP, false);
        vm.prank(account);
        uint256 gasBefore = gasleft();
        uint256 out = guard.swap(address(usdc), address(weth), FEE, amountIn, 0, intent);
        console.log("TradeGuard.swap gas (in-test call)", gasBefore - gasleft());

        assertEq(out, expectedOut);
        assertEq(weth.balanceOf(account) - wethBefore, expectedOut);
        assertEq(usdcBefore - usdc.balanceOf(account), amountIn);
        assertEq(weth.balanceOf(address(guard)), 0);
        assertEq(usdc.balanceOf(address(guard)), 0);
        assertEq(guard.spentTodayUsd(), ROUTINE_CAP);
        assertEq(guard.remainingDailyUsd(), DAILY_CAP - ROUTINE_CAP);
    }

    function test_swap_wethToUsdc_notionalFromChainlink() public {
        uint256 amountIn = 0.05e18;
        uint256 expectedNotional = amountIn * ethPrice8 / 1e18;
        uint256 out = _swap(address(weth), address(usdc), amountIn);
        assertEq(guard.spentTodayUsd(), expectedNotional);
        (, uint256 fairOut, uint256 floorOut) = guard.quote(address(weth), address(usdc), amountIn);
        assertEq(fairOut, expectedNotional / 100);
        assertGe(out, floorOut);
    }

    function test_userMinimumAboveFloorIsEnforced() public {
        uint256 amountIn = _usdc(50e8);
        uint256 expectedOut = _quote(address(usdc), address(weth), amountIn);
        vm.prank(account);
        vm.expectRevert(bytes("Too little received"));
        guard.swap(address(usdc), address(weth), FEE, amountIn, expectedOut + 1, bytes32(0));
    }

    function test_views() public view {
        (uint256 routine, uint256 large, uint256 daily, uint16 bps, uint32 age) = guard.limits();
        assertEq(routine, ROUTINE_CAP);
        assertEq(large, LARGE_CAP);
        assertEq(daily, DAILY_CAP);
        assertEq(bps, SLIPPAGE_BPS);
        assertEq(age, MAX_ORACLE_AGE);
        assertEq(guard.account(), account);
        assertEq(guard.router(), ROUTER);
        assertEq(guard.universalRouter(), UNIVERSAL_ROUTER);

        (bool allowed, address feed, uint8 decimals) = guard.assets(address(weth));
        assertTrue(allowed);
        assertEq(feed, ETH_USD);
        assertEq(decimals, 18);
        (allowed, feed, decimals) = guard.assets(address(usdc));
        assertTrue(allowed);
        assertEq(feed, address(0));
        assertEq(decimals, 6);
        assertEq(guard.allowedAssets().length, 2);
        assertTrue(guard.feeTierAllowed(FEE));
        assertFalse(guard.feeTierAllowed(3000));

        (uint256 p, uint256 updatedAt) = guard.priceUsd(address(usdc));
        assertEq(p, 1e8);
        assertEq(updatedAt, block.timestamp);
        (p,) = guard.priceUsd(address(weth));
        assertEq(p, ethPrice8);
        assertEq(guard.remainingDailyUsd(), DAILY_CAP);
    }

    // ---------------------------------------------------------------- rejections

    function test_revert_notAccount() public {
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.swap(address(usdc), address(weth), FEE, 1e6, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.swapLarge(address(usdc), address(weth), FEE, 1e6, 0, bytes32(0));
    }

    function test_revert_assetNotAllowed() public {
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        vm.startPrank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.AssetNotAllowed.selector, address(other)));
        guard.swap(address(other), address(weth), FEE, 1e18, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.AssetNotAllowed.selector, address(other)));
        guard.swap(address(usdc), address(other), FEE, 1e6, 0, bytes32(0));
        vm.stopPrank();
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.AssetNotAllowed.selector, address(other)));
        guard.priceUsd(address(other));
    }

    function test_revert_sameAsset() public {
        vm.prank(account);
        vm.expectRevert(TradeGuard.SameAsset.selector);
        guard.swap(address(usdc), address(usdc), FEE, 1e6, 0, bytes32(0));
    }

    function test_revert_feeTierNotAllowed() public {
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.FeeTierNotAllowed.selector, uint24(3000)));
        guard.swap(address(usdc), address(weth), 3000, 1e6, 0, bytes32(0));
    }

    function test_revert_zeroAmount() public {
        vm.prank(account);
        vm.expectRevert(TradeGuard.ZeroAmount.selector);
        guard.swap(address(usdc), address(weth), FEE, 0, 0, bytes32(0));
    }

    function test_tradeTooLarge_routineButLargeSucceeds() public {
        uint256 amountIn = _usdc(1_000e8);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.TradeTooLarge.selector, 1_000e8, ROUTINE_CAP));
        guard.swap(address(usdc), address(weth), FEE, amountIn, 0, bytes32(0));

        // Up to the large cap goes through swapLarge, outside the daily budget.
        uint256 wethBefore = weth.balanceOf(account);
        vm.prank(account);
        uint256 out = guard.swapLarge(address(usdc), address(weth), FEE, _usdc(LARGE_CAP), 0, keccak256("big"));
        assertGt(out, 0);
        assertEq(weth.balanceOf(account) - wethBefore, out);
        assertEq(guard.spentTodayUsd(), 0);

        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.TradeTooLarge.selector, LARGE_CAP + 1e8, LARGE_CAP));
        guard.swapLarge(address(usdc), address(weth), FEE, _usdc(LARGE_CAP + 1e8), 0, bytes32(0));
    }

    function test_dailyCap_exceededThenResetsNextDay() public {
        uint256 amountIn = _usdc(ROUTINE_CAP);
        _swap(address(usdc), address(weth), amountIn);
        _swap(address(usdc), address(weth), amountIn);
        assertEq(guard.spentTodayUsd(), 2 * ROUTINE_CAP);
        assertEq(guard.remainingDailyUsd(), DAILY_CAP - 2 * ROUTINE_CAP);

        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.DailyCapExceeded.selector, 3 * ROUTINE_CAP, DAILY_CAP));
        guard.swap(address(usdc), address(weth), FEE, amountIn, 0, bytes32(0));

        // A smaller trade still fits the remaining budget.
        _swap(address(usdc), address(weth), _usdc(DAILY_CAP - 2 * ROUTINE_CAP));
        assertEq(guard.remainingDailyUsd(), 0);

        vm.warp((block.timestamp / 1 days + 1) * 1 days);
        _refreshOracle();
        assertEq(guard.spentTodayUsd(), 0);
        assertEq(guard.remainingDailyUsd(), DAILY_CAP);
        _swap(address(usdc), address(weth), amountIn);
        assertEq(guard.spentTodayUsd(), ROUTINE_CAP);
    }

    function test_revert_staleOracle() public {
        (,,, uint256 updatedAt,) = IAggregatorV3(ETH_USD).latestRoundData();
        vm.warp(updatedAt + MAX_ORACLE_AGE + 1);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.StaleOracle.selector, ETH_USD, updatedAt));
        guard.swap(address(usdc), address(weth), FEE, 1e6, 0, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.StaleOracle.selector, ETH_USD, updatedAt));
        guard.priceUsd(address(weth));
        // $1 assets have no oracle to go stale.
        (uint256 p,) = guard.priceUsd(address(usdc));
        assertEq(p, 1e8);
    }

    function test_revert_badOracleAnswer() public {
        vm.mockCall(
            ETH_USD,
            abi.encodeWithSelector(IAggregatorV3.latestRoundData.selector),
            abi.encode(uint80(1), int256(0), block.timestamp, block.timestamp, uint80(1))
        );
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.BadOracleAnswer.selector, ETH_USD, int256(0)));
        guard.swap(address(usdc), address(weth), FEE, 1e6, 0, bytes32(0));
    }

    function test_oracleFloor_blocksSwapAgainstManipulatedPool() public {
        // A whale dumps kWETH into the pool directly, pushing its price ~10% under Chainlink.
        address whale = makeAddr("whale");
        weth.mint(whale, 1_000e18);
        vm.startPrank(whale);
        weth.approve(ROUTER, type(uint256).max);
        ISwapRouter02(ROUTER).exactInputSingle(
            ISwapRouter02.ExactInputSingleParams(address(weth), address(usdc), FEE, whale, 1_000e18, 0, 0)
        );
        vm.stopPrank();

        // Selling kWETH now returns far less kUSDC than the oracle says it is worth.
        uint256 amountIn = 0.05e18;
        (,, uint256 floorOut) = guard.quote(address(weth), address(usdc), amountIn);
        assertLt(_quote(address(weth), address(usdc), amountIn), floorOut);

        // Even with no user minimum, the guard's oracle floor makes the router refuse.
        vm.prank(account);
        vm.expectRevert(bytes("Too little received"));
        guard.swap(address(weth), address(usdc), FEE, amountIn, 0, bytes32(0));
        assertEq(guard.spentTodayUsd(), 0);
    }

    // ---------------------------------------------------------------- routed path (Universal Router)

    function test_swapRouted_paysAccountAndSharesTheBudget() public {
        uint256 amountIn = _usdc(ROUTINE_CAP);
        uint256 expectedOut = _quote(address(usdc), address(weth), amountIn);
        uint256 wethBefore = weth.balanceOf(account);
        uint256 usdcBefore = usdc.balanceOf(account);
        (bytes memory commands, bytes[] memory inputs) = _route(address(usdc), address(weth), account, CONTRACT_BALANCE);
        vm.expectEmit(true, true, true, true, address(guard));
        emit TradeExecuted(keccak256("routed"), address(usdc), address(weth), amountIn, expectedOut, ROUTINE_CAP, false);
        vm.prank(account);
        uint256 out = guard.swapRouted(
            address(usdc), address(weth), amountIn, 0, keccak256("routed"), commands, inputs, block.timestamp
        );

        assertEq(out, expectedOut);
        assertEq(weth.balanceOf(account) - wethBefore, expectedOut);
        assertEq(usdcBefore - usdc.balanceOf(account), amountIn);
        assertEq(usdc.balanceOf(UNIVERSAL_ROUTER), 0);
        assertEq(usdc.balanceOf(address(guard)), 0);
        assertEq(weth.balanceOf(address(guard)), 0);
        // Routine trades share one budget, whichever route they take.
        assertEq(guard.spentTodayUsd(), ROUTINE_CAP);
        _swap(address(usdc), address(weth), amountIn);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.DailyCapExceeded.selector, 3 * ROUTINE_CAP, DAILY_CAP));
        guard.swapRouted(address(usdc), address(weth), amountIn, 0, bytes32(0), commands, inputs, block.timestamp);
    }

    function test_swapRouted_wethToUsdc() public {
        uint256 amountIn = 0.02e18;
        (,, uint256 floorOut) = guard.quote(address(weth), address(usdc), amountIn);
        uint256 out = _swapRouted(address(weth), address(usdc), amountIn, account, CONTRACT_BALANCE);
        assertGe(out, floorOut);
        assertEq(guard.spentTodayUsd(), amountIn * ethPrice8 / 1e18);
    }

    function test_swapRouted_revertsWhenRoutePaysSomeoneElse() public {
        address attacker = makeAddr("attacker");
        uint256 amountIn = _usdc(50e8);
        (,, uint256 floorOut) = guard.quote(address(usdc), address(weth), amountIn);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.InsufficientOutput.selector, 0, floorOut));
        _swapRouted(address(usdc), address(weth), amountIn, attacker, CONTRACT_BALANCE);
        assertEq(weth.balanceOf(attacker), 0);
        assertEq(guard.spentTodayUsd(), 0);
    }

    function test_swapRouted_revertsWhenRouteLeavesInputBehind() public {
        uint256 amountIn = _usdc(50e8);
        // The route swaps only half of what the guard paid in; the rest would sit in the router for anyone to sweep.
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.RouteLeftInput.selector, amountIn / 2));
        _swapRouted(address(usdc), address(weth), amountIn, account, amountIn / 2);
        // An empty route swaps nothing at all.
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.RouteLeftInput.selector, amountIn));
        guard.swapRouted(address(usdc), address(weth), amountIn, 0, bytes32(0), "", new bytes[](0), block.timestamp);
    }

    function test_swapRouted_oracleFloorAndMinimumApply() public {
        uint256 amountIn = _usdc(50e8);
        uint256 expectedOut = _quote(address(usdc), address(weth), amountIn);
        (bytes memory commands, bytes[] memory inputs) = _route(address(usdc), address(weth), account, CONTRACT_BALANCE);
        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.InsufficientOutput.selector, expectedOut, expectedOut + 1));
        guard.swapRouted(address(usdc), address(weth), amountIn, expectedOut + 1, bytes32(0), commands, inputs, block.timestamp);

        // Push the pool ~10% under Chainlink: selling kWETH along any route now pays less than the oracle floor.
        address whale = makeAddr("whale");
        weth.mint(whale, 1_000e18);
        vm.startPrank(whale);
        weth.approve(ROUTER, type(uint256).max);
        ISwapRouter02(ROUTER).exactInputSingle(
            ISwapRouter02.ExactInputSingleParams(address(weth), address(usdc), FEE, whale, 1_000e18, 0, 0)
        );
        vm.stopPrank();
        uint256 sellIn = 0.02e18;
        (,, uint256 floorOut) = guard.quote(address(weth), address(usdc), sellIn);
        uint256 poolOut = _quote(address(weth), address(usdc), sellIn);
        assertLt(poolOut, floorOut);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.InsufficientOutput.selector, poolOut, floorOut));
        _swapRouted(address(weth), address(usdc), sellIn, account, CONTRACT_BALANCE);
    }

    function test_swapRouted_capsAndAccessApply() public {
        (bytes memory commands, bytes[] memory inputs) = _route(address(usdc), address(weth), account, CONTRACT_BALANCE);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.swapRouted(address(usdc), address(weth), 1e6, 0, bytes32(0), commands, inputs, block.timestamp);

        vm.startPrank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.TradeTooLarge.selector, 1_000e8, ROUTINE_CAP));
        guard.swapRouted(address(usdc), address(weth), _usdc(1_000e8), 0, bytes32(0), commands, inputs, block.timestamp);
        MockERC20 other = new MockERC20("Other", "OTH", 18);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.AssetNotAllowed.selector, address(other)));
        guard.swapRouted(address(usdc), address(other), 1e6, 0, bytes32(0), commands, inputs, block.timestamp);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- configuration

    function test_setters_onlyAccount() public {
        TradeGuard.Limits memory l = TradeGuard.Limits(1e8, 2e8, 3e8, 50, 2 hours);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.setLimits(l);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.setAsset(address(weth), false, address(0));
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.NotAccount.selector, address(this)));
        guard.setFeeTier(3000, true);

        vm.startPrank(account);
        vm.expectEmit(address(guard));
        emit TradeGuard.LimitsUpdated(1e8, 2e8, 3e8, 50, 2 hours);
        guard.setLimits(l);

        vm.expectEmit(true, false, false, true, address(guard));
        emit TradeGuard.AssetUpdated(address(weth), false, ETH_USD);
        guard.setAsset(address(weth), false, ETH_USD);

        vm.expectEmit(address(guard));
        emit TradeGuard.FeeTierUpdated(3000, true);
        guard.setFeeTier(3000, true);
        vm.stopPrank();

        (uint256 routine,,, uint16 bps, uint32 age) = guard.limits();
        assertEq(routine, 1e8);
        assertEq(bps, 50);
        assertEq(age, 2 hours);
        address[] memory allowed = guard.allowedAssets();
        assertEq(allowed.length, 1);
        assertEq(allowed[0], address(usdc));
        assertTrue(guard.feeTierAllowed(3000));

        vm.prank(account);
        vm.expectRevert(abi.encodeWithSelector(TradeGuard.AssetNotAllowed.selector, address(weth)));
        guard.swap(address(usdc), address(weth), FEE, 1e6, 0, bytes32(0));

        // Re-allowing restores trading.
        vm.prank(account);
        guard.setAsset(address(weth), true, ETH_USD);
        assertEq(guard.allowedAssets().length, 2);
        _swap(address(usdc), address(weth), 1e6);
    }
}
