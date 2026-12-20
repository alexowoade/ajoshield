// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";
import {AjoCreditPassport} from "../contracts/AjoCreditPassport.sol";
import {AjoShieldRelayer} from "../contracts/AjoShieldRelayer.sol";

/// @notice Deploy AjoShieldFactory (v3 hardening: createHardenedCircle, FHE
/// maxDiscountBps cap, reserveShift pool + sweepReserve, holdbackShift escrow
/// + slashing, AjoCreditPassport early-round gate, uniform silent-zero
/// distributeRoundBatch, stealthRecipient, submitRelayed), isolated
/// AjoCreditPassport, and standalone AjoShieldRelayer (EIP-712 batched bids
/// + Groth16/Semaphore ZK membership hook).
/// Broadcast command (keystore):
///   forge script script/DeployFactory.s.sol --rpc-url https://bsc-testnet-rpc.publicnode.com \
///     --broadcast --account ajoshield_deployer
contract DeployFactory is Script {
    function run()
        external
        returns (AjoShieldFactory factory, AjoCreditPassport passport, AjoShieldRelayer relayer)
    {
        vm.startBroadcast();
        factory = new AjoShieldFactory();
        passport = new AjoCreditPassport(address(factory));
        relayer = new AjoShieldRelayer();
        vm.stopBroadcast();

        console2.log("AjoShieldFactory:", address(factory));
        console2.log("AjoCreditPassport:", address(passport));
        console2.log("AjoShieldRelayer:", address(relayer));
        console2.log("WrappersRegistry:", factory.wrappersRegistry());
    }
}
