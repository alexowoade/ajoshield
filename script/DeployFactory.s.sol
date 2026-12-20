// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";
import {AjoCreditPassport} from "../contracts/AjoCreditPassport.sol";

/// @notice Deploy fresh AjoShieldFactory (v2.1: allowTransient receiver,
/// FHE.randEuint16 tie-breaker, handle-injection guards, WrappersRegistry
/// verification) + isolated AjoCreditPassport (Zama v0.14 delegated standing).
/// Token is per-circle: pass canonical BSC testnet cUSDCMock
/// (0xbD875FBC6048461f703691793049Da082CeF9e78) or AjoTestToken at createCircle.
/// Broadcast command (keystore):
///   forge script script/DeployFactory.s.sol --rpc-url https://bsc-testnet-rpc.publicnode.com \
///     --broadcast --account ajoshield_deployer
contract DeployFactory is Script {
    function run() external returns (AjoShieldFactory factory, AjoCreditPassport passport) {
        vm.startBroadcast();
        factory = new AjoShieldFactory();
        passport = new AjoCreditPassport(address(factory));
        vm.stopBroadcast();

        console2.log("AjoShieldFactory:", address(factory));
        console2.log("AjoCreditPassport:", address(passport));
        console2.log("WrappersRegistry:", factory.wrappersRegistry());
    }
}
