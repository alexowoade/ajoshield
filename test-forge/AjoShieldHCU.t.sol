// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {AjoShield} from "../contracts/AjoShield.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";

/// @notice HCU benchmark for settleRound (the FHE-heaviest call) at
/// circle sizes 4, 6 and 8, using fhevm-forge metering, plus v2 worst
/// cases: settle with 7 deadline auto-fills, single permissionless
/// autoFill, and final-round settle carrying cleanStanding.
/// Caps referenced in fhevm-forge docs: 20,000,000 HCU per transaction,
/// 5,000,000 max handle depth. Confirm BSC testnet caps at 22 Dec workshop.
///
/// Wording discipline: the FHE operation SEQUENCE is branchless — the
/// same ops run regardless of encrypted values (proven below by equal
/// HCU across value scenarios). EVM gas is NOT literally constant
/// across paths (first-write vs update, initialized checks), so never
/// claim "constant gas"; claim "same branchless FHE sequence".
contract AjoShieldHCUTest is TestFhevm {
    uint64 internal constant ROUND_SECS = 120;
    uint64 internal constant BOND_SECS = 2_592_000; // 30 days

    function _members(uint256 n) internal returns (address[] memory members) {
        members = new address[](n);
        for (uint256 i = 0; i < n; i++) {
            members[i] = makeAddr(string(abi.encodePacked("member", i)));
        }
    }

    function _bondAll(AjoShield ajo, address[] memory members) internal {
        for (uint256 i = 0; i < members.length; i++) {
            (externalEuint64 bond, bytes memory proof) = encryptUint64(50, address(ajo), members[i]);
            vm.prank(members[i]);
            ajo.postBond(bond, proof);
        }
    }

    function _submit(AjoShield ajo, address member, uint64 contribution, uint64 bid) internal {
        (externalEuint64 contrib, bytes memory cProof) = encryptUint64(contribution, address(ajo), member);
        (externalEuint64 bidEnc, bytes memory bProof) = encryptUint64(bid, address(ajo), member);
        vm.prank(member);
        ajo.submit(contrib, cProof, bidEnc, bProof);
    }

    function _setupCircle(uint256 n) internal returns (AjoShield ajo, address[] memory members) {
        ajo = new AjoShield();
        members = _members(n);
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);
        for (uint256 i = 0; i < n; i++) {
            _submit(ajo, members[i], 100, uint64(10 * (i + 1)));
        }
    }

    function _assertCaps(FhevmHCUMeter memory hcu) internal pure {
        assertLt(hcu.transaction, 20_000_000, "per-tx HCU cap");
        assertLt(hcu.maxHandle, 5_000_000, "depth HCU cap");
    }

    function _benchSettle(uint256 n) internal returns (FhevmHCUMeter memory hcu) {
        (AjoShield ajo,) = _setupCircle(n);
        resetHCU();
        ajo.settleRound();
        hcu = lastHCU();
        emit log_named_uint(string(abi.encodePacked("settleRound HCU tx N=", n)), hcu.transaction);
        emit log_named_uint(string(abi.encodePacked("settleRound HCU maxHandle N=", n)), hcu.maxHandle);
        _assertCaps(hcu);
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

    /// @notice v2 worst case: N=8, only one member submits. Inline
    /// settle fills are capped at MAX_SETTLE_AUTO_FILLS=3 (7 inline
    /// fills + final-round cleanStanding exceeds the 20M HCU tx cap,
    /// reproduced during development), so settle reverts until the
    /// excess is pre-filled permissionlessly, then settles with the
    /// remaining 3 inline fills.
    function testHCUSettleN8With7MissingPrefillThenSettle() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members(8);
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);
        _submit(ajo, members[0], 100, 10);
        vm.warp(block.timestamp + ROUND_SECS + 1);
        vm.expectRevert(abi.encodeWithSelector(AjoShield.TooManyAutoFills.selector, 7));
        ajo.settleRound();
        for (uint256 i = 1; i <= 4; i++) {
            ajo.autoFill(members[i]); // permissionless pre-fills
        }
        resetHCU();
        ajo.settleRound(); // 3 inline fills remain
        FhevmHCUMeter memory hcu = lastHCU();
        emit log_named_uint("settleRound+3autoFill HCU tx N=8", hcu.transaction);
        emit log_named_uint("settleRound+3autoFill HCU maxHandle N=8", hcu.maxHandle);
        _assertCaps(hcu);
        assertTrue(ajo.roundSettled(0));
        // 100 + 7*50 bond cover = 450 < 800: pot short.
        assertFalse(decryptPublic(ajo.potFullProof(0)));
    }

    /// @notice Single permissionless autoFill: the split path that keeps
    /// settleRound HCU bounded if many members miss a deadline.
    function testHCUAutoFillSingleN8() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members(8);
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);
        _submit(ajo, members[0], 100, 10);
        vm.warp(block.timestamp + ROUND_SECS + 1);
        resetHCU();
        ajo.autoFill(members[1]);
        FhevmHCUMeter memory hcu = lastHCU();
        emit log_named_uint("autoFill HCU tx N=8", hcu.transaction);
        emit log_named_uint("autoFill HCU maxHandle N=8", hcu.maxHandle);
        _assertCaps(hcu);
        assertTrue(ajo.submittedThisRound(members[1]));
    }

    /// @notice Final-round settle at N=8 carries per-member
    /// cleanStanding (eq + ge + and) on top of normal settlement.
    function testHCUFinalSettleN8CleanStanding() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members(8);
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);
        for (uint256 round = 0; round < 7; round++) {
            for (uint256 i = 0; i < 8; i++) {
                _submit(ajo, members[i], 100, 0);
            }
            ajo.settleRound();
        }
        for (uint256 i = 0; i < 8; i++) {
            _submit(ajo, members[i], 100, 0);
        }
        resetHCU();
        ajo.settleRound();
        FhevmHCUMeter memory hcu = lastHCU();
        emit log_named_uint("finalSettle+cleanStanding HCU tx N=8", hcu.transaction);
        emit log_named_uint("finalSettle+cleanStanding HCU maxHandle N=8", hcu.maxHandle);
        _assertCaps(hcu);
        assertEq(uint256(ajo.phase()), 3); // Complete
    }

    /// @notice Branchless-sequence proof: settleRound HCU is identical
    /// whether bids are all zero with full contributions, or varied
    /// with shortfalls auto-covered from bond. Same FHE op sequence
    /// regardless of encrypted values (not a constant-EVM-gas claim).
    function testHCUBranchlessSequenceAcrossValues() public {
        // Scenario 1: full contributions, zero bids.
        AjoShield ajo1 = new AjoShield();
        address[] memory members = _members(4);
        ajo1.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo1, members);
        for (uint256 i = 0; i < 4; i++) {
            _submit(ajo1, members[i], 100, 0);
        }
        resetHCU();
        ajo1.settleRound();
        FhevmHCUMeter memory hcu1 = lastHCU();

        // Scenario 2: short contributions (bond auto-cover), varied bids.
        AjoShield ajo2 = new AjoShield();
        ajo2.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo2, members);
        _submit(ajo2, members[0], 10, 61);
        _submit(ajo2, members[1], 55, 7);
        _submit(ajo2, members[2], 99, 33);
        _submit(ajo2, members[3], 0, 1);
        resetHCU();
        ajo2.settleRound();
        FhevmHCUMeter memory hcu2 = lastHCU();

        emit log_named_uint("branchless settle HCU zero-bid/full-pay N=4", hcu1.transaction);
        emit log_named_uint("branchless settle HCU varied-bid/shortfall N=4", hcu2.transaction);
        assertEq(hcu1.transaction, hcu2.transaction, "same FHE sequence regardless of values");
        _assertCaps(hcu1);
        _assertCaps(hcu2);
    }

    /// @notice Factory deploy + createCircle gas and deployed sizes.
    function testFactorySizeAndGas() public {
        uint256 gasBefore = gasleft();
        AjoShieldFactory factory = new AjoShieldFactory();
        emit log_named_uint("factory deploy gas", gasBefore - gasleft());
        emit log_named_uint("factory deployed size", address(factory).code.length);
        assertLt(address(factory).code.length, 24_576, "EIP-170");

        address[] memory members = _members(4);
        gasBefore = gasleft();
        (uint256 id, address ajo) =
            factory.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        emit log_named_uint("factory createCircle gas", gasBefore - gasleft());
        emit log_named_uint("AjoShield deployed size", ajo.code.length);
        assertEq(id, 0);
        assertEq(factory.circleCount(), 1);
        assertEq(factory.circleAt(0), ajo);
        assertTrue(factory.isCircle(ajo));
        assertLt(ajo.code.length, 24_576, "EIP-170");
    }
    /// @notice True worst case: final round N=8, 7 missing. Direct
    /// settle reverts TooManyAutoFills (7 inline fills + cleanStanding
    /// measured over the 20M HCU tx cap); after 4 permissionless
    /// pre-fills, settle with 3 inline fills + cleanStanding is the
    /// heaviest settle transaction the contract allows.
    function testHCUFinalSettleN8With7MissingPrefillThenSettle() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members(8);
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);
        for (uint256 round = 0; round < 7; round++) {
            for (uint256 i = 0; i < 8; i++) _submit(ajo, members[i], 100, 0);
            ajo.settleRound();
        }
        _submit(ajo, members[0], 100, 0);
        vm.warp(block.timestamp + ROUND_SECS + 1);
        vm.expectRevert(abi.encodeWithSelector(AjoShield.TooManyAutoFills.selector, 7));
        ajo.settleRound();
        for (uint256 i = 1; i <= 4; i++) {
            ajo.autoFill(members[i]);
        }
        resetHCU();
        ajo.settleRound();
        FhevmHCUMeter memory hcu = lastHCU();
        emit log_named_uint("finalSettle+3autoFill+clean HCU tx N=8", hcu.transaction);
        emit log_named_uint("finalSettle+3autoFill+clean HCU maxHandle N=8", hcu.maxHandle);
        _assertCaps(hcu);
        assertEq(uint256(ajo.phase()), 3); // Complete
    }
}
