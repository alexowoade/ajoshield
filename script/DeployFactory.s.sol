// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";

/// @notice Deploy ONLY a fresh AjoShieldFactory (embeds current
/// AjoShield creation code, incl. the allowTransient receiver patch).
/// Token is per-circle, so no token redeploy is needed: pass the
/// existing AjoTestToken or canonical cUSDCMock at createCircle.
/// DO NOT RUN without Alex's explicit go. Later command (keystore):
///   forge script script/DeployFactory.s.sol --rpc-url bsc_testnet \
///     --broadcast --account ajoshield_deployer
contract DeployFactory is Script {
    function run() external returns (AjoShieldFactory factory) {
        vm.startBroadcast();
        factory = new AjoShieldFactory();
        vm.stopBroadcast();
    }
}
