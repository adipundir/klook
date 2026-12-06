// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IMLDSAVerifier, ML_DSA_44} from "mldsa-solidity/IMLDSAVerifier.sol";
import {MLDSAPublicKeys} from "mldsa-solidity/MLDSAPublicKeys.sol";

/// @title PQGate — forwards a call to the governed account only with an ML-DSA-44 signature
/// @notice The account's only broadcaster. Anyone may relay; the post-quantum signature of the
///         sentinel key over `digest(accountCall)` is the authority. Each signature binds the
///         chain, this gate, the account, the current nonce and the exact call bytes, so it works
///         once. Only allowlisted account selectors can be forwarded.
contract PQGate {
    /// keccak256("klook.PQGate.v1")
    bytes32 private constant DOMAIN = keccak256("klook.PQGate.v1");
    uint256 private constant ML_DSA_44_PUBLIC_KEY_BYTES = 1312;

    address public immutable account;
    address public immutable verifier;
    bytes32 public immutable publicKeyHash;
    /// SSTORE2 data contract holding the key (see MLDSAPublicKeys).
    address private immutable _publicKeyPointer;

    uint256 public nonce;
    mapping(bytes4 selector => bool) public isSelectorAllowed;

    event Submitted(uint256 indexed nonce, bytes4 indexed selector, bytes32 callHash, address relayer);

    error BadSignature();
    error SelectorNotAllowed(bytes4 selector);
    error InvalidCall();
    error InvalidPublicKeyLength(uint256 length);

    constructor(address account_, address verifier_, bytes memory publicKey_, bytes4[] memory allowedSelectors_) {
        if (publicKey_.length != ML_DSA_44_PUBLIC_KEY_BYTES) revert InvalidPublicKeyLength(publicKey_.length);
        account = account_;
        verifier = verifier_;
        publicKeyHash = keccak256(publicKey_);
        _publicKeyPointer = MLDSAPublicKeys.store(publicKey_);
        for (uint256 i; i < allowedSelectors_.length; ++i) {
            isSelectorAllowed[allowedSelectors_[i]] = true;
        }
    }

    function publicKey() public view returns (bytes memory) {
        return MLDSAPublicKeys.load(_publicKeyPointer);
    }

    /// @notice The 32-byte message the sentinel signs for `accountCall` at the current nonce.
    function digest(bytes calldata accountCall) external view returns (bytes32) {
        return _digest(accountCall, nonce);
    }

    /// @notice Verifies the sentinel's signature over `digest(accountCall)` and forwards the
    ///         call to the account; bubbles the account's revert data verbatim.
    function submit(bytes calldata accountCall, bytes calldata signature) external returns (bytes memory result) {
        if (accountCall.length < 4) revert InvalidCall();
        bytes4 selector = bytes4(accountCall[:4]);
        if (!isSelectorAllowed[selector]) revert SelectorNotAllowed(selector);
        uint256 used = nonce;
        bytes32 d = _digest(accountCall, used);
        if (!IMLDSAVerifier(verifier).verify(ML_DSA_44, publicKey(), abi.encodePacked(d), signature)) {
            revert BadSignature();
        }
        nonce = used + 1;
        bytes32 callHash = keccak256(accountCall);
        emit Submitted(used, selector, callHash, msg.sender);
        bool ok;
        (ok, result) = account.call(accountCall);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }

    function _digest(bytes calldata accountCall, uint256 n) private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN, block.chainid, address(this), account, n, keccak256(accountCall)));
    }
}
