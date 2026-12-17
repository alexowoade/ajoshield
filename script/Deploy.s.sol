// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {AjoShield} from "../contracts/AjoShield.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";
import {AjoTestToken} from "../contracts/AjoTestToken.sol";

/// @notice Deploy AjoTestToken + AjoShield + AjoShieldFactory to BSC
/// testnet (chain 97). DO NOT RUN without Alex's explicit go. Needs a
/// funded testnet key supplied securely (forge keystore / env), never
/// committed.
/// Later command:
///   forge script script/Deploy.s.sol --rpc-url bsc_testnet --broadcast --account <keystore-name>
/// Canonical BSC testnet cUSDCMock (read-only verified 17 Dec 2026):
/// 0xbD875FBC6048461f703691793049Da082CeF9e78 — pass as token_ to
/// createCircle for canonical mode, re-confirm at 22 Dec workshop.
/// NEVER use 0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639: Sepolia,
/// zero code on chain 97. Live cUSDCMock compatibility is unclaimed
/// until a real chain-97 circle runs against it.
contract Deploy is Script {
    function run() external returns (AjoTestToken token, AjoShield ajo, AjoShieldFactory factory) {
        vm.startBroadcast();
        token = new AjoTestToken();
        ajo = new AjoShield();
        factory = new AjoShieldFactory();
        vm.stopBroadcast();
    }
}
