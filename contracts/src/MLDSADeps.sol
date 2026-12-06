// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Pulls mldsa-solidity's deployables into this build so their artifacts land in out/:
// out/MLDSAVerifier.sol/MLDSAVerifier.json and out/MLDSAKeyFactory.sol/MLDSAKeyFactory.json.
import {MLDSAVerifier} from "mldsa-solidity/MLDSAVerifier.sol";
import {MLDSAKeyFactory} from "mldsa-solidity/MLDSAKeyFactory.sol";
