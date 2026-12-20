// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FhevmHCUMeter} from "@fhevm/forge/IFhevm.sol";
import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {AjoShield} from "../contracts/AjoShield.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";
import {AjoCreditPassport} from "../contracts/AjoCreditPassport.sol";
import {AjoShieldRelayer, IZkMembershipVerifier} from "../contracts/AjoShieldRelayer.sol";
import {AjoTestToken} from "../contracts/AjoTestToken.sol";

contract MockZkVerifier is IZkMembershipVerifier {
    bytes32 public expectedProofHash;
    constructor(bytes32 h) { expectedProofHash = h; }
    function verifyMembership(bytes32, uint256, bytes calldata proof) external view returns (bool) {
        return keccak256(proof) == expectedProofHash;
    }
}

contract AjoShieldV3HardeningTest is TestFhevm {
    uint64 internal constant ROUND_SECS = 120;
    uint64 internal constant BOND_SECS = 2_592_000;
    bytes32 internal constant BID_TYPEHASH =
        keccak256("RelayedBid(address ajo,address member,uint256 round,uint256 nonce,bytes32 bidHandle,uint256 deadline)");

    function _makeAccounts(uint256 n, uint256 seed) internal pure returns (address[] memory addrs, uint256[] memory pks) {
        addrs = new address[](n);
        pks = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            pks[i] = seed + i + 1;
            addrs[i] = vm.addr(pks[i]);
        }
    }

    function _bondAll(AjoShield ajo, address[] memory m, uint64 amt) internal {
        for (uint256 i = 0; i < m.length; i++) {
            (externalEuint64 b, bytes memory p) = encryptUint64(amt, address(ajo), m[i]);
            vm.prank(m[i]);
            ajo.postBond(b, p);
        }
    }

    function _sub(AjoShield ajo, address who, uint64 c, uint64 b) internal {
        (externalEuint64 ce, bytes memory cp) = encryptUint64(c, address(ajo), who);
        (externalEuint64 be, bytes memory bp) = encryptUint64(b, address(ajo), who);
        vm.prank(who);
        ajo.submit(ce, cp, be, bp);
    }

    function _assertCaps(FhevmHCUMeter memory hcu) internal pure {
        assertLt(hcu.transaction, 20_000_000, "per-tx HCU cap");
        assertLt(hcu.maxHandle, 5_000_000, "depth HCU cap");
    }

    /// @notice Proves Limits #3 (maxDiscountBps + reserveBps), #4 (uniform silent-zero batch distribution),
    /// #1 (stealth payout routing), and #5 (early-win holdback escrow + slashing on default).
    function testV3DiscountCapReserveHoldbackStealthAndBatchDistribute() public {
        (address[] memory m, uint256[] memory pks) = _makeAccounts(4, 0x1000);
        uint256 stealthPk = 0x9001;
        address stealthAlice = vm.addr(stealthPk);
        uint256 resPk = 0x9002;
        address resAddr = vm.addr(resPk);

        AjoTestToken tok = new AjoTestToken();
        AjoShieldFactory fac = new AjoShieldFactory();
        AjoShieldFactory.HardeningParams memory hp = AjoShieldFactory.HardeningParams({
            maxDiscountBps: 2000, // 20% of 400 pot = cap 80
            reserveShift: 3,      // 1/8 (12.5%) of winningBid -> reservePool (10)
            holdbackShift: 2,     // 1/4 (25%) of base payout escrowed (80 of 320)
            earlyRoundGateCount: 0,
            passportGate: address(0),
            passportGateCircle: address(0),
            authorizedRelayer: address(0),
            reserveRecipient: resAddr
        });
        (, address ajoAddr) = fac.createHardenedCircle(m, 100, 50, address(tok), ROUND_SECS, BOND_SECS, false, hp);
        AjoShield ajo = AjoShield(ajoAddr);
        tok.faucetMint(ajoAddr, 2000);
        _bondAll(ajo, m, 50);

        // Limit #1: Alice registers a fresh stealth address for payouts.
        vm.prank(m[0]);
        ajo.setStealthRecipient(stealthAlice);

        // Round 0: Alice bids 200 (clamped to 80 by maxDiscountBps=2000).
        _sub(ajo, m[0], 100, 200);
        _sub(ajo, m[1], 100, 20);
        _sub(ajo, m[2], 100, 10);
        _sub(ajo, m[3], 100, 0);
        ajo.settleRound();

        // Clamped bid=80 -> reserve=8, distBid=72 (24/non-winner), grossPayout=320 -> holdback=80, net=240.
        assertEq(decrypt(ajo.claimableOf(m[0]), ajoAddr, pks[0]), 241);
        assertEq(decrypt(ajo.holdbackOf(m[0]), ajoAddr, pks[0]), 80);

        // Limit #4: permissionless uniform silent-zero batch distribution to all 4 members.
        resetHCU();
        ajo.distributeRoundBatch();
        FhevmHCUMeter memory batchHcu = lastHCU();
        emit log_named_uint("distributeRoundBatch HCU tx N=4", batchHcu.transaction);
        _assertCaps(batchHcu);

        assertEq(decrypt(tok.confidentialBalanceOf(stealthAlice), address(tok), stealthPk), 241);
        assertEq(euint64.unwrap(tok.confidentialBalanceOf(m[0])), bytes32(0));
        assertEq(decrypt(tok.confidentialBalanceOf(m[1]), address(tok), pks[1]), 0);
        assertEq(decrypt(ajo.claimableOf(m[0]), ajoAddr, pks[0]), 0);

        // Limit #5: Alice defaults in Round 1 (pays 0). Bond (50) + slashed holdback (50 of 80) keep pot 100% full.
        _sub(ajo, m[0], 0, 0);
        _sub(ajo, m[1], 100, 0);
        _sub(ajo, m[2], 100, 0);
        _sub(ajo, m[3], 100, 0);
        ajo.settleRound();
        assertTrue(decryptPublic(ajo.potFullProof(1)));
        assertEq(decrypt(ajo.bondOf(m[0]), ajoAddr, pks[0]), 0);
        assertEq(decrypt(ajo.holdbackOf(m[0]), ajoAddr, pks[0]), 30);

        // Finish Rounds 2 and 3 cleanly, then sweep reservePool (zero locked dust).
        for (uint256 r = 2; r < 4; r++) {
            for (uint256 i = 0; i < 4; i++) _sub(ajo, m[i], 100, 0);
            ajo.settleRound();
        }
        ajo.sweepReserve();
        assertEq(decrypt(tok.confidentialBalanceOf(resAddr), address(tok), resPk), 10);
        vm.prank(m[0]);
        ajo.reclaimBond();
        assertEq(decrypt(ajo.holdbackOf(m[0]), ajoAddr, pks[0]), 0);
    }

    /// @notice Proves Limit #5: AjoCreditPassport early-round gating zeroes unproven wallets' Round 0 bids.
    function testV3PassportEarlyRoundGate() public {
        (address[] memory m, uint256[] memory pks) = _makeAccounts(4, 0x2000);
        AjoShieldFactory fac = new AjoShieldFactory();
        AjoCreditPassport passport = new AjoCreditPassport(address(fac));

        // Circle 1 completes cleanly; only Alice publishes standing to AjoCreditPassport.
        (, address c1Addr) = fac.createCircle(m, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        AjoShield c1 = AjoShield(c1Addr);
        _bondAll(c1, m, 50);
        for (uint256 r = 0; r < 4; r++) {
            for (uint256 i = 0; i < 4; i++) _sub(c1, m[i], 100, 0);
            c1.settleRound();
        }
        vm.prank(m[0]);
        c1.publishStandingToPassport(address(passport));

        // Circle 2 gates Round 0 to passport holders from Circle 1.
        AjoShieldFactory.HardeningParams memory hp = AjoShieldFactory.HardeningParams({
            maxDiscountBps: 0, reserveShift: 0, holdbackShift: 0,
            earlyRoundGateCount: 1,
            passportGate: address(passport),
            passportGateCircle: c1Addr,
            authorizedRelayer: address(0),
            reserveRecipient: address(0)
        });
        (, address c2Addr) = fac.createHardenedCircle(m, 100, 50, address(0), ROUND_SECS, BOND_SECS, false, hp);
        AjoShield c2 = AjoShield(c2Addr);
        _bondAll(c2, m, 50);

        // Unproven wallets bid high (90, 80, 70), proven Alice bids 10 -> Alice still wins Round 0.
        _sub(c2, m[0], 100, 10);
        _sub(c2, m[1], 100, 90);
        _sub(c2, m[2], 100, 80);
        _sub(c2, m[3], 100, 70);
        c2.settleRound();

        assertEq(decrypt(c2.claimableOf(m[0]), c2Addr, pks[0]), 391); // 400 - 10 + 1 remainder
        assertEq(decrypt(c2.claimableOf(m[1]), c2Addr, pks[1]), 0);
    }

    function _buildRelayedBid(AjoShieldRelayer relayer, address ajoAddr, address member, uint256 pk, uint64 bidVal)
        internal returns (AjoShieldRelayer.RelayedBid memory)
    {
        uint256 dl = block.timestamp + 300;
        (externalEuint64 encB, bytes memory bProof) = encryptUint64(bidVal, address(relayer), makeAddr("relayerEoa"));
        bytes32 sh = keccak256(abi.encode(BID_TYPEHASH, ajoAddr, member, uint256(0), uint256(0), externalEuint64.unwrap(encB), dl));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", relayer.domainSeparator(), sh)));
        return AjoShieldRelayer.RelayedBid(member, encB, bProof, dl, v, r, s);
    }

    function _deployRelayedCircle(address[] memory m, address relayer) internal returns (AjoShield ajo) {
        AjoShieldFactory fac = new AjoShieldFactory();
        AjoShieldFactory.HardeningParams memory hp = AjoShieldFactory.HardeningParams({
            maxDiscountBps: 2000, reserveShift: 0, holdbackShift: 0, earlyRoundGateCount: 0,
            passportGate: address(0), passportGateCircle: address(0),
            authorizedRelayer: relayer, reserveRecipient: address(0)
        });
        (, address ajoAddr) = fac.createHardenedCircle(m, 50, 200, address(0), ROUND_SECS, BOND_SECS, false, hp);
        ajo = AjoShield(ajoAddr);
    }

    /// @notice Proves Limit #1: EIP-712 atomic batched relayed bids + HCU budget.
    function testV3RelayedBatchEip712() public {
        (address[] memory m, uint256[] memory pks) = _makeAccounts(4, 0x3000);
        AjoShieldRelayer relayer = new AjoShieldRelayer();
        AjoShield ajo = _deployRelayedCircle(m, address(relayer));
        _bondAll(ajo, m, 200);

        AjoShieldRelayer.RelayedBid[] memory batch = new AjoShieldRelayer.RelayedBid[](4);
        for (uint256 i = 0; i < 4; i++) {
            batch[i] = _buildRelayedBid(relayer, address(ajo), m[i], pks[i], uint64(10 * (i + 1)));
        }

        resetHCU();
        vm.prank(makeAddr("relayerEoa"));
        relayer.submitRelayedBidsBatch(address(ajo), batch);
        FhevmHCUMeter memory hcu = lastHCU();
        emit log_named_uint("submitRelayedBidsBatch HCU tx N=4", hcu.transaction);
        _assertCaps(hcu);

        assertEq(ajo.submissionsThisRound(), 4);
        assertEq(relayer.relayNonce(address(ajo), m[0]), 1);
        ajo.settleRound();
        assertTrue(decryptPublic(ajo.potFullProof(0)));
    }

    /// @notice Proves Limit #1: Groth16/Semaphore ZK membership hook and nullifier replay protection.
    function testV3ZkMembershipAndNullifier() public {
        (address[] memory m,) = _makeAccounts(4, 0x3500);
        AjoShieldRelayer relayer = new AjoShieldRelayer();
        AjoShield ajo = _deployRelayedCircle(m, address(relayer));
        bytes memory okProof = hex"deadbeef";
        MockZkVerifier zkVer = new MockZkVerifier(keccak256(okProof));

        vm.prank(m[0]);
        relayer.configureZk(address(ajo), address(zkVer), bytes32(uint256(0x1234)));
        _bondAll(ajo, m, 200);

        address relayerEoa = makeAddr("relayerEoa");
        (externalEuint64 zkBid, bytes memory zkBidProof) = encryptUint64(5, address(relayer), relayerEoa);

        vm.prank(relayerEoa);
        vm.expectRevert(AjoShieldRelayer.InvalidZkProof.selector);
        relayer.submitWithZkMembership(address(ajo), m[0], zkBid, zkBidProof, 777, hex"bad0");

        vm.prank(relayerEoa);
        relayer.submitWithZkMembership(address(ajo), m[0], zkBid, zkBidProof, 777, okProof);
        assertTrue(relayer.zkNullifierUsed(address(ajo), 777));

        vm.prank(relayerEoa);
        vm.expectRevert(AjoShieldRelayer.NullifierUsed.selector);
        relayer.submitWithZkMembership(address(ajo), m[1], zkBid, zkBidProof, 777, okProof);
    }

    /// @notice Proves worst-case N=8 fully hardened settleRound and distributeRoundBatch stay under 20M HCU.
    function testV3WorstCaseN8HardenedSettleAndBatchHCU() public {
        (address[] memory m,) = _makeAccounts(8, 0x4000);
        AjoShield ajo = new AjoShield();
        ajo.createCircle(m, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        ajo.configureHardening(2000, 3, 2, 0, address(0), address(0), address(0), makeAddr("res"));
        _bondAll(ajo, m, 50);
        for (uint256 i = 0; i < 8; i++) _sub(ajo, m[i], 100, uint64(25 * (i + 1)));

        resetHCU();
        ajo.settleRound();
        FhevmHCUMeter memory settleHcu = lastHCU();
        emit log_named_uint("v3 hardened settleRound HCU tx N=8", settleHcu.transaction);
        emit log_named_uint("v3 hardened settleRound HCU maxHandle N=8", settleHcu.maxHandle);
        _assertCaps(settleHcu);

        resetHCU();
        ajo.distributeRoundBatch();
        FhevmHCUMeter memory distHcu = lastHCU();
        emit log_named_uint("v3 distributeRoundBatch HCU tx N=8", distHcu.transaction);
        emit log_named_uint("v3 distributeRoundBatch HCU maxHandle N=8", distHcu.maxHandle);
        _assertCaps(distHcu);
    }
}
