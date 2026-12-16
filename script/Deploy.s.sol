// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {AjoShield} from "../contracts/AjoShield.sol";
import {AjoTestToken} from "../contracts/AjoTestToken.sol";

/// @notice Deploy AjoTestToken + AjoShield to BSC testnet (chain 97).
/// DO NOT RUN without Alex's explicit go. Needs a funded testnet key
/// supplied securely (forge keystore / env), never committed.
/// Later command:
///   forge script script/Deploy.s.sol --rpc-url bsc_testnet --broadcast --account <keystore-name>
/// TODO(22 Dec workshop): confirm canonical cUSDT/wrapper addresses;
/// if Zama provides one, deploy AjoShield against it instead of the
/// faucet test token.
contract Deploy is Script {
    function run() external returns (AjoTestToken token, AjoShield ajo) {
        vm.startBroadcast();
        token = new AjoTestToken();
        ajo = new AjoShield();
        vm.stopBroadcast();
    }
}
