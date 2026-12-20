// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {AjoShield} from "../contracts/AjoShield.sol";
import {AjoShieldFactory} from "../contracts/AjoShieldFactory.sol";
import {AjoCreditPassport} from "../contracts/AjoCreditPassport.sol";

interface IACLDelegation {
    function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate) external;
    function revokeDelegationForUserDecryption(address delegate, address contractAddress) external;
}

/// @dev Uses ZamaBscConfig routing to read active ACL state without hardcoding getters.
contract AclReader is ZamaBscConfig {
    function isAllowed64(euint64 handle, address account) external view returns (bool) {
        return FHE.isAllowed(handle, account);
    }

    function isAllowedBool(ebool handle, address account) external view returns (bool) {
        return FHE.isAllowed(handle, account);
    }

    function delegationExpiry(address delegator, address delegate, address contractAddr)
        external
        view
        returns (uint64)
    {
        return FHE.getDelegatedUserDecryptionExpirationDate(delegator, delegate, contractAddr);
    }
}

/// @dev Malicious token harness that attempts ciphertext handle injection into onConfidentialTransferReceived.
contract MaliciousHandleInjectionToken {
    function inject(AjoShield ajo, address victim, euint64 stolenHandle) external {
        ajo.onConfidentialTransferReceived(victim, victim, stolenHandle, "");
    }
}

/// @dev Minimal mock of Zama's ConfidentialTokenWrappersRegistry for factory gating tests.
contract MockWrappersRegistry {
    mapping(address => bool) public valid;

    function setValid(address token, bool ok) external {
        valid[token] = ok;
    }

    function isConfidentialTokenValid(address token) external view returns (bool) {
        return valid[token];
    }
}

/// @dev Factory subclass pointing wrappersRegistry() at MockWrappersRegistry on local chainid 31337.
contract TestableRegistryFactory is AjoShieldFactory {
    address private immutable _mockRegistry;

    constructor(address mockRegistry_) {
        _mockRegistry = mockRegistry_;
    }

    function wrappersRegistry() public view override returns (address) {
        return _mockRegistry;
    }
}

contract AjoShieldAdversarialTest is TestFhevm {
    address internal constant LOCAL_ACL = 0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D;
    uint64 internal constant ROUND_SECS = 2_592_000;
    uint64 internal constant BOND_SECS = 2_592_000;

    AclReader internal aclReader;

    address internal alice;
    uint256 internal alicePk;
    address internal bob;
    uint256 internal bobPk;
    address internal carol;
    uint256 internal carolPk;
    address internal dave;
    uint256 internal davePk;
    address internal lender;
    uint256 internal lenderPk;

    function setUp() public override {
        super.setUp();
        aclReader = new AclReader();
        (alice, alicePk) = makeAddrAndKey("alice");
        (bob, bobPk) = makeAddrAndKey("bob");
        (carol, carolPk) = makeAddrAndKey("carol");
        (dave, davePk) = makeAddrAndKey("dave");
        (lender, lenderPk) = makeAddrAndKey("lender");
    }

    function _members4() internal view returns (address[] memory m) {
        m = new address[](4);
        m[0] = alice;
        m[1] = bob;
        m[2] = carol;
        m[3] = dave;
    }

    function _bondAll(AjoShield ajo, address[] memory members) internal {
        for (uint256 i = 0; i < members.length; i++) {
            (externalEuint64 bond, bytes memory proof) = encryptUint64(50, address(ajo), members[i]);
            vm.prank(members[i]);
            ajo.postBond(bond, proof);
        }
    }

    function _submit(AjoShield ajo, address member, uint64 contrib, uint64 bid) internal {
        (externalEuint64 cEnc, bytes memory cProof) = encryptUint64(contrib, address(ajo), member);
        (externalEuint64 bEnc, bytes memory bProof) = encryptUint64(bid, address(ajo), member);
        vm.prank(member);
        ajo.submit(cEnc, cProof, bEnc, bProof);
    }

    /// @notice 1. Handle-injection defense on onConfidentialTransferReceived.
    function testHandleInjectionRejectedInReceiverHook() public {
        MaliciousHandleInjectionToken badToken = new MaliciousHandleInjectionToken();
        AjoShield ajo = new AjoShield();
        address[] memory members = _members4();
        ajo.createCircle(members, 100, 50, address(badToken), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);

        // Victim's encrypted bond handle — badToken has NO ACL on this handle.
        euint64 stolenBondHandle = ajo.bondOf(alice);
        assertFalse(aclReader.isAllowed64(stolenBondHandle, address(badToken)));

        vm.expectRevert(AjoShield.UnauthorizedHandle.selector);
        badToken.inject(ajo, bob, stolenBondHandle);
    }

    /// @notice 2. Provenance & handle-injection defense on AjoCreditPassport.
    function testPassportRejectsUnregisteredCaller() public {
        AjoShieldFactory factory = new AjoShieldFactory();
        AjoCreditPassport passport = new AjoCreditPassport(address(factory));

        // Standalone circle NOT deployed by factory must be rejected.
        AjoShield rogue = new AjoShield();
        address[] memory members = _members4();
        rogue.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(rogue, members);
        for (uint256 r = 0; r < 4; r++) {
            for (uint256 i = 0; i < 4; i++) {
                _submit(rogue, members[i], 100, uint64(10 * (i + 1)));
            }
            rogue.settleRound();
        }

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AjoCreditPassport.NotRegisteredCircle.selector, address(rogue)));
        rogue.publishStandingToPassport(address(passport));
    }

    /// @notice 3. Peer/outsider ACL isolation + mid-cycle dividend sealing.
    function testPeerAndMidCycleAclIsolation() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members4();
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);

        _submit(ajo, alice, 100, 40);
        _submit(ajo, bob, 100, 10);
        _submit(ajo, carol, 100, 0);
        _submit(ajo, dave, 100, 30);
        ajo.settleRound();

        // Peer & outsider cannot decrypt Alice's claimable or bond.
        assertTrue(aclReader.isAllowed64(ajo.claimableOf(alice), alice));
        assertFalse(aclReader.isAllowed64(ajo.claimableOf(alice), bob));
        assertFalse(aclReader.isAllowed64(ajo.claimableOf(alice), lender));
        assertFalse(aclReader.isAllowed64(ajo.bondOf(alice), bob));

        // Mid-cycle dividend stays sealed even from its own recipient until CycleComplete.
        assertFalse(aclReader.isAllowed64(ajo.accruedDividendOf(bob), bob));
    }

    /// @notice 4. Blind silent-zero withdrawals prevent balance/winner revert oracles.
    function testSilentZeroOverWithdrawalAndDecoyWithdrawNeverRevert() public {
        AjoShield ajo = new AjoShield();
        address[] memory members = _members4();
        ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(ajo, members);

        // Alice wins Round 0 (400 - 40 + rem 1 = 361); Bob has 0 claimable.
        _submit(ajo, alice, 100, 40);
        _submit(ajo, bob, 100, 10);
        _submit(ajo, carol, 100, 0);
        _submit(ajo, dave, 100, 30);
        ajo.settleRound();

        // Bob executes both a decoy enc(0) withdrawal and an over-withdrawal probe enc(500): neither reverts.
        (externalEuint64 zeroEnc, bytes memory zeroProof) = encryptUint64(0, address(ajo), bob);
        vm.prank(bob);
        ajo.withdraw(zeroEnc, zeroProof);

        (externalEuint64 probeEnc, bytes memory probeProof) = encryptUint64(500, address(ajo), bob);
        vm.prank(bob);
        ajo.withdraw(probeEnc, probeProof);
        assertEq(decrypt(ajo.claimableOf(bob), address(ajo), bobPk), 0);

        // Alice probes over-withdrawal enc(999): silent-zero leaves 361 untouched.
        (externalEuint64 overEnc, bytes memory overProof) = encryptUint64(999, address(ajo), alice);
        vm.prank(alice);
        ajo.withdraw(overEnc, overProof);
        assertEq(decrypt(ajo.claimableOf(alice), address(ajo), alicePk), 361);

        // Exact withdrawal moves 361 -> claimable drops to 0.
        (externalEuint64 exactEnc, bytes memory exactProof) = encryptUint64(361, address(ajo), alice);
        vm.prank(alice);
        ajo.withdraw(exactEnc, exactProof);
        assertEq(decrypt(ajo.claimableOf(alice), address(ajo), alicePk), 0);
    }

    /// @notice 5. Encrypted random tie-breaking resolves all-tied bids cleanly without index-0 lock.
    function testEncryptedRandomTieBreakingResolvesWithoutIndexZeroLock() public {
        address[] memory members = _members4();
        uint256[4] memory pks = [alicePk, bobPk, carolPk, davePk];

        // Full 4-round all-tied cycle: every member wins exactly once (payout = 400 - 25 + rem 1 = 376).
        AjoShield fullCircle = new AjoShield();
        fullCircle.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        _bondAll(fullCircle, members);
        for (uint256 r = 0; r < 4; r++) {
            for (uint256 i = 0; i < 4; i++) {
                _submit(fullCircle, members[i], 100, 25);
            }
            fullCircle.settleRound();
            assertTrue(decryptPublic(fullCircle.potFullProof(r)));
        }
        for (uint256 i = 0; i < 4; i++) {
            assertEq(decrypt(fullCircle.claimableOf(members[i]), address(fullCircle), pks[i]), 376);
        }

        // Across 10 independent all-tied Round 0 auctions, verify winner is not locked to index 0.
        uint256 nonZeroWins = 0;
        for (uint256 trial = 0; trial < 10; trial++) {
            AjoShield ajo = new AjoShield();
            ajo.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
            _bondAll(ajo, members);
            for (uint256 i = 0; i < 4; i++) {
                _submit(ajo, members[i], 100, 25);
            }
            ajo.settleRound();

            uint256 winnersThisTrial = 0;
            for (uint256 i = 0; i < 4; i++) {
                uint64 c = decrypt(ajo.claimableOf(members[i]), address(ajo), pks[i]);
                if (c == 376) {
                    winnersThisTrial++;
                    if (i > 0) nonZeroWins++;
                } else {
                    assertEq(c, 0);
                }
            }
            assertEq(winnersThisTrial, 1, "exactly one winner per tied round");
        }
        emit log_named_uint("non-index-0 wins across 10 tied trials", nonZeroWins);
        assertGt(nonZeroWins, 0, "tie-breaker must not lock to member index 0");
    }

    /// @notice 6. Zama v0.14 delegated credit proof on AjoCreditPassport: time-bounded, revocable, zero blast radius on AjoShield.
    function testCreditPassportV014DelegationRevocationAndIsolation() public {
        assertGt(LOCAL_ACL.code.length, 0, "local ACL predeploy must exist");

        AjoShieldFactory factory = new AjoShieldFactory();
        AjoCreditPassport passport = new AjoCreditPassport(address(factory));
        address[] memory members = _members4();

        (, address ajoAddr) = factory.createCircle(members, 100, 50, address(0), ROUND_SECS, BOND_SECS);
        AjoShield ajo = AjoShield(ajoAddr);
        _bondAll(ajo, members);

        for (uint256 r = 0; r < 4; r++) {
            for (uint256 i = 0; i < 4; i++) {
                _submit(ajo, members[i], 100, uint64(5 * (i + 1)));
            }
            ajo.settleRound();
        }

        // Alice publishes only her cleanStanding bit to isolated AjoCreditPassport.
        vm.prank(alice);
        ajo.publishStandingToPassport(address(passport));
        assertTrue(passport.hasRecorded(ajoAddr, alice));
        assertTrue(decrypt(passport.standingOf(ajoAddr, alice), address(passport), alicePk));

        // Before delegation: lender has zero access on passport and zero delegation on AjoShield.
        assertEq(passport.delegationExpiry(alice, lender), 0);
        assertEq(aclReader.delegationExpiry(alice, lender, ajoAddr), 0);
        assertFalse(aclReader.isAllowedBool(passport.standingOf(ajoAddr, alice), lender));

        // Alice (EOA) delegates ONLY AjoCreditPassport to lender for 1 hour via Zama v0.14 IACL.
        uint64 expiry = uint64(block.timestamp + 3600);
        vm.prank(alice);
        IACLDelegation(LOCAL_ACL).delegateForUserDecryption(lender, address(passport), expiry);

        assertEq(passport.delegationExpiry(alice, lender), expiry);
        // Critical isolation guarantee: AjoShield (claimableOf, bondOf, depositOf) has ZERO delegation.
        assertEq(aclReader.delegationExpiry(alice, lender, ajoAddr), 0);
        assertFalse(aclReader.isAllowed64(ajo.claimableOf(alice), lender));
        assertFalse(aclReader.isAllowed64(ajo.bondOf(alice), lender));

        // Zama v0.14 ACL enforces one delegate/revoke state transition per block.
        vm.roll(block.number + 1);
        vm.prank(alice);
        IACLDelegation(LOCAL_ACL).revokeDelegationForUserDecryption(lender, address(passport));
        assertEq(passport.delegationExpiry(alice, lender), 0);
    }

    /// @notice 7. Canonical WrappersRegistry gating in AjoShieldFactory.
    function testCanonicalFactoryRegistryGating() public {
        MockWrappersRegistry reg = new MockWrappersRegistry();
        TestableRegistryFactory factory = new TestableRegistryFactory(address(reg));
        address[] memory members = _members4();
        address demoToken = makeAddr("demoToken");
        address canonicalToken = makeAddr("canonicalToken");

        // Unregistered token is rejected by createCanonicalCircle, allowed as non-canonical by createCircle.
        vm.expectRevert(abi.encodeWithSelector(AjoShieldFactory.TokenNotCanonical.selector, demoToken));
        factory.createCanonicalCircle(members, 100, 50, demoToken, ROUND_SECS, BOND_SECS);

        (, address demoAjo) = factory.createCircle(members, 100, 50, demoToken, ROUND_SECS, BOND_SECS);
        assertTrue(factory.isCircle(demoAjo));
        assertFalse(factory.isCanonicalCircle(demoAjo));

        // Register canonicalToken -> createCanonicalCircle succeeds and marks isCanonicalCircle = true.
        reg.setValid(canonicalToken, true);
        (, address canonAjo) = factory.createCanonicalCircle(members, 100, 50, canonicalToken, ROUND_SECS, BOND_SECS);
        assertTrue(factory.isCircle(canonAjo));
        assertTrue(factory.isCanonicalCircle(canonAjo));
    }
}
