// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {AjoShield} from "../contracts/AjoShield.sol";

/// @notice HCU benchmark for settleRound (the FHE-heaviest call) at
/// circle sizes 4, 6 and 8, using fhevm-forge metering.
/// Caps referenced in fhevm-forge docs: 20,000,000 HCU per transaction,
/// 5,000,000 max handle depth. Confirm BSC testnet caps at 22 Dec workshop.
contract AjoShieldHCUTest is TestFhevm {
    function _setupCircle(uint256 n) internal returns (AjoShield ajo, address[] memory members) {
        ajo = new AjoShield();
        members = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            members[i] = makeAddr(string(abi.encodePacked("member", i)));
        }
        ajo.createCircle(members, 100, 50, address(0));
        for (uint256 i = 0; i < n; i++) {
            (externalEuint64 bond, bytes memory proof) = encryptUint64(50, address(ajo), members[i]);
            vm.prank(members[i]);
            ajo.postBond(bond, proof);
        }
        for (uint256 i = 0; i < n; i++) {
            (externalEuint64 contrib, bytes memory cProof) = encryptUint64(100, address(ajo), members[i]);
            (externalEuint64 bid, bytes memory bProof) =
                encryptUint64(uint64(10 * (i + 1)), address(ajo), members[i]);
            vm.prank(members[i]);
            ajo.submit(contrib, cProof, bid, bProof);
        }
    }

    function _benchSettle(uint256 n) internal returns (FhevmHCUMeter memory hcu) {
        (AjoShield ajo,) = _setupCircle(n);
        resetHCU();
        ajo.settleRound();
        hcu = lastHCU();
        emit log_named_uint(string(abi.encodePacked("settleRound HCU tx N=", n)), hcu.transaction);
        emit log_named_uint(string(abi.encodePacked("settleRound HCU maxHandle N=", n)), hcu.maxHandle);
        assertLt(hcu.transaction, 20_000_000, "per-tx HCU cap");
        assertLt(hcu.maxHandle, 5_000_000, "depth HCU cap");
        assertTrue(ajo.roundSettled(0));
        assertTrue(decryptPublic(ajo.potFullProof(0)));
    }

    function testHCUSettleN4() public {
        _benchSettle(4);
    }

    function testHCUSettleN6() public {
        _benchSettle(6);
    }

    function testHCUSettleN8() public {
        _benchSettle(8);
    }
}
