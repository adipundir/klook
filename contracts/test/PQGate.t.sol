// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {ML_DSA_44} from "mldsa-solidity/IMLDSAVerifier.sol";
import {MLDSAVerifier} from "mldsa-solidity/MLDSAVerifier.sol";
import {MLDSAKeyFactory} from "mldsa-solidity/MLDSAKeyFactory.sol";

import {PQGate} from "../src/PQGate.sol";

/// Stands in for the governed account: records forwarded calls, can be told to revert.
contract MockAccount {
    error Boom(uint256 value);

    uint256 public calls;
    uint256 public lastValue;
    address public lastCaller;
    bool public shouldRevert;

    function setShouldRevert(bool v) external {
        shouldRevert = v;
    }

    function execute(uint256 value) external returns (uint256) {
        if (shouldRevert) revert Boom(value);
        calls++;
        lastValue = value;
        lastCaller = msg.sender;
        return value * 2;
    }

    function forbidden() external {}
}

contract PQGateTest is Test {
    bytes32 constant SEED = keccak256("klook sentinel test seed");

    MLDSAKeyFactory factory;
    MLDSAVerifier verifier;
    MockAccount account;
    PQGate gate;
    bytes publicKey;

    event Submitted(uint256 indexed nonce, bytes4 indexed selector, bytes32 callHash, address relayer);

    function setUp() public {
        factory = new MLDSAKeyFactory();
        verifier = new MLDSAVerifier(address(factory));
        account = new MockAccount();
        publicKey = _ffi("pubkey", "");
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = MockAccount.execute.selector;
        gate = new PQGate(address(account), address(verifier), publicKey, selectors);
    }

    function _ffi(string memory cmd, string memory message) internal returns (bytes memory) {
        string[] memory args = new string[](bytes(message).length == 0 ? 4 : 5);
        args[0] = "node";
        args[1] = "script/mldsa-sign.mjs";
        args[2] = cmd;
        args[3] = vm.toString(SEED);
        if (bytes(message).length != 0) args[4] = message;
        return vm.ffi(args);
    }

    function _sign(bytes memory accountCall) internal returns (bytes memory) {
        return _ffi("sign", vm.toString(gate.digest(accountCall)));
    }

    function _call(uint256 value) internal pure returns (bytes memory) {
        return abi.encodeCall(MockAccount.execute, (value));
    }

    function test_views() public view {
        assertEq(publicKey.length, 1312);
        assertEq(gate.publicKey(), publicKey);
        assertEq(gate.publicKeyHash(), keccak256(publicKey));
        assertEq(gate.account(), address(account));
        assertEq(gate.verifier(), address(verifier));
        assertEq(gate.nonce(), 0);
        assertTrue(gate.isSelectorAllowed(MockAccount.execute.selector));
        assertFalse(gate.isSelectorAllowed(MockAccount.forbidden.selector));

        bytes memory c = _call(1);
        assertEq(
            gate.digest(c),
            keccak256(
                abi.encode(
                    keccak256("klook.PQGate.v1"), block.chainid, address(gate), address(account), uint256(0), keccak256(c)
                )
            )
        );
    }

    function test_validSignatureForwardsCall() public {
        bytes memory c = _call(21);
        bytes memory sig = _sign(c);
        assertEq(sig.length, 2420);
        address relayer = makeAddr("relayer");

        vm.expectEmit(address(gate));
        emit Submitted(0, MockAccount.execute.selector, keccak256(c), relayer);
        vm.prank(relayer);
        bytes memory result = gate.submit(c, sig);

        assertEq(abi.decode(result, (uint256)), 42);
        assertEq(account.calls(), 1);
        assertEq(account.lastValue(), 21);
        assertEq(account.lastCaller(), address(gate));
        assertEq(gate.nonce(), 1);

        // The next call signs over the new nonce.
        bytes memory c2 = _call(5);
        gate.submit(c2, _sign(c2));
        assertEq(account.calls(), 2);
        assertEq(gate.nonce(), 2);
    }

    function test_revert_wrongSignature() public {
        bytes memory c = _call(1);
        bytes memory sig = _sign(c);
        sig[100] = bytes1(uint8(sig[100]) ^ 0x01);
        vm.expectRevert(PQGate.BadSignature.selector);
        gate.submit(c, sig);

        // A valid signature over a different call does not authorise this one.
        bytes memory other = _sign(_call(2));
        vm.expectRevert(PQGate.BadSignature.selector);
        gate.submit(c, other);
        assertEq(gate.nonce(), 0);
    }

    function test_revert_selectorNotAllowed() public {
        bytes memory c = abi.encodeCall(MockAccount.forbidden, ());
        bytes memory sig = _sign(c);
        vm.expectRevert(abi.encodeWithSelector(PQGate.SelectorNotAllowed.selector, MockAccount.forbidden.selector));
        gate.submit(c, sig);
    }

    function test_revert_invalidCall() public {
        vm.expectRevert(PQGate.InvalidCall.selector);
        gate.submit(hex"aabbcc", "");
    }

    function test_revert_replay() public {
        bytes memory c = _call(7);
        bytes memory sig = _sign(c);
        gate.submit(c, sig);
        vm.expectRevert(PQGate.BadSignature.selector);
        gate.submit(c, sig);
        assertEq(account.calls(), 1);
    }

    function test_innerRevertBubbles() public {
        account.setShouldRevert(true);
        bytes memory c = _call(9);
        bytes memory sig = _sign(c);
        vm.expectRevert(abi.encodeWithSelector(MockAccount.Boom.selector, 9));
        gate.submit(c, sig);
        // The revert rolls back the nonce bump, so the same signature works once the account recovers.
        assertEq(gate.nonce(), 0);
        account.setShouldRevert(false);
        gate.submit(c, sig);
        assertEq(gate.nonce(), 1);
    }

    function test_revert_badKeyLength() public {
        vm.expectRevert(abi.encodeWithSelector(PQGate.InvalidPublicKeyLength.selector, 1311));
        new PQGate(address(account), address(verifier), new bytes(1311), new bytes4[](0));
    }

    /// Gas of `submit`: full verification (key not registered), then the factory fast path.
    function test_gas_submit_unregisteredThenRegistered() public {
        bytes memory c = _call(1);
        bytes memory sig = _sign(c);
        uint256 g = gasleft();
        gate.submit(c, sig);
        uint256 slow = g - gasleft();

        bytes32 pkHash = keccak256(publicKey);
        assertFalse(factory.isRegistered(ML_DSA_44, pkHash));
        g = gasleft();
        factory.registerA(ML_DSA_44, publicKey);
        uint256 regA = g - gasleft();
        g = gasleft();
        factory.registerT(ML_DSA_44, publicKey);
        uint256 regT = g - gasleft();
        assertTrue(factory.isRegistered(ML_DSA_44, pkHash));

        c = _call(2);
        sig = _sign(c);
        g = gasleft();
        gate.submit(c, sig);
        uint256 fast = g - gasleft();

        console.log("PQGate.submit gas, key NOT registered (full verify):", slow);
        console.log("MLDSAKeyFactory.registerA(0, pk) gas:", regA);
        console.log("MLDSAKeyFactory.registerT(0, pk) gas:", regT);
        console.log("PQGate.submit gas, key registered (fast path):", fast);
        assertLt(fast, slow);
        assertEq(account.calls(), 2);
    }
}
