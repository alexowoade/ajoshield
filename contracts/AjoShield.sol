// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint16, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";

interface IAjoCreditPassport {
    function recordStanding(address member, ebool standing) external;
    function hasRecorded(address circle, address member) external view returns (bool);
}
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IConfidentialToken} from "./IConfidentialToken.sol";
import {IERC7984Receiver} from "./AjoTestToken.sol";

/// @title AjoShield — the savings circle where need stays private.
/// @notice Sealed-bid ajo/esusu/tanda/stokvel for BNB Chain Privacy
/// Hackathon (Zama track). Each round every member submits an encrypted
/// contribution and an encrypted discount bid (zero allowed, so sending
/// reveals nothing). The highest discount wins the pot now; the discount
/// is shared back as dividend. Losing bids stay sealed forever.
///
/// Mechanics (v3 spec):
///  1. Silent bond auto-cover: a short contribution is topped up from the
///     member's encrypted bond homomorphically. The round still clears
///     and nobody learns who had a rough month (until a bond exhausts).
///  2. Oblivious payout crediting: settlement updates EVERY member's
///     encrypted claimable balance in one transaction; only the winner's
///     actually jumps. Outsiders see only `roundSettled`.
///  3. Cycle-end dividend accrual: dividend shares accrue encrypted and
///     become member-decryptable only after the final round, so nobody
///     can back-calculate a round's winning discount from their share.
///
/// Honest limits (see README threat model): member addresses, timing and
/// membership are public; the aggregate dividend total is visible to each
/// member at cycle end; withdrawal timing partially leaks; the bond caps
/// default, it does not eliminate it.
///
/// @dev v2 (17 Dec 2026): liveness deadlines + auto-fill, on-chain
/// potFull verification via FHE.checkSignatures, cleanStanding
/// attestation. Token movement is isolated behind IConfidentialToken;
/// when `token` is unset the contract runs ledger-only (local tests).
/// The token seam is generic ERC-7984: deposits credit the ACTUAL
/// transferred amount and withdrawals debit the ACTUAL amount the token
/// returns, so silent-zero tokens cannot desync the ledger. Canonical
/// BSC testnet cUSDCMock is 0xbD875FBC6048461f703691793049Da082CeF9e78
/// (read-only verified 17 Dec); the lookalike
/// 0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639 is Sepolia, has zero code
/// on BSC testnet (chain 97), and must NEVER be used. Live cUSDCMock
/// compatibility is NOT claimed until a real chain-97 circle runs
/// against it; mock-token tests only prove the seam is token-agnostic.
contract AjoShield is ZamaBscConfig, IERC7984Receiver {
    enum Phase {
        Setup, // circle not created yet
        Bonding, // members post encrypted bonds
        Active, // rounds running
        Complete, // all rounds settled, dividends unlocked
        Aborted // bonding deadline passed incomplete; reclaim open
    }

    uint8 public constant MIN_MEMBERS = 4;
    uint8 public constant MAX_MEMBERS = 8;
    /// @notice Max deadline auto-fills settleRound performs inline.
    /// Measured (test-forge, fhevm-forge metering, 20M HCU/tx cap):
    /// final-round N=8 settle + cleanStanding = 12.84M HCU, each
    /// auto-fill adds ~1.36M, so 7 inline fills in a final round
    /// exceeds the cap (HCUTransactionLimitExceeded, reproduced in
    /// tests). Capping inline fills at 3 keeps every settle tx at
    /// ~16.9M worst case; beyond that, callers pre-fill with the
    /// permissionless autoFill(member) and then settle.
    uint256 public constant MAX_SETTLE_AUTO_FILLS = 3;

    Phase public phase;
    address[] public members;
    mapping(address => uint256) public memberIndexPlusOne;
    uint64 public contributionTarget; // plaintext: known to the circle by design
    uint64 public bondTarget; // plaintext target; actual bond balance is encrypted
    uint256 public currentRound; // 0-based; total rounds == members.length
    IConfidentialToken public token; // optional ERC-7984 seam; zero = ledger-only

    // Encrypted per-member state. ACL: allowThis always; member allow only
    // where documented in README ACL map.
    mapping(address => euint64) private _bond;
    mapping(address => euint64) private _claimable;
    mapping(address => euint64) private _accruedDividend;
    mapping(address => ebool) private _hasWon; // encrypted: winner identity stays sealed
    mapping(address => euint64) private _deposit; // actual token amounts received via transferAndCall

    // Per-round submissions.
    mapping(address => bool) public submittedThisRound;
    mapping(address => euint64) private _roundContribution; // effective, after auto-cover
    mapping(address => euint64) private _roundBid;
    uint256 public submissionsThisRound;
    uint256 public bondsPosted;

    /// @notice Public proof handle per round: pot reached the full target.
    /// The ONLY handle made publicly decryptable.
    mapping(uint256 => ebool) public potFullProof;
    mapping(uint256 => bool) public roundSettled;

    // ---- v2 state, APPEND-ONLY below this line. ----
    // Storage layout above is frozen: _roundBid sits at slot 13 and the
    // ACL-denial proof (tests + live demo) reads that raw slot. New
    // state must only ever be appended after roundSettled.
    uint64 public roundDuration; // seconds per round, set at createCircle
    uint64 public bondDuration; // seconds to finish bonding
    uint256 public bondDeadline; // createCircle time + bondDuration
    uint256 public roundDeadline; // round-open time + roundDuration
    mapping(address => euint64) private _initialBond; // bond as posted, for cleanStanding
    mapping(address => ebool) private _cleanStanding; // computed at final settle
    mapping(uint256 => bool) public potFullVerified; // checkSignatures passed on-chain
    mapping(uint256 => bool) public potFullOutcome; // verified cleartext; valid iff potFullVerified
    // ---- v3 hardening state, APPEND-ONLY below this line. ----
    address public circleCreator;
    uint16 public maxDiscountBps;
    uint8 public reserveShift;
    uint8 public holdbackShift;
    uint8 public earlyRoundGateCount;
    address public passportGate;
    address public passportGateCircle;
    address public authorizedRelayer;
    address public reserveRecipient;
    euint64 private _reservePool;
    mapping(address => euint64) private _holdback;
    mapping(address => address) public stealthRecipient;

    event CircleCreated(uint256 memberCount, uint64 contributionTarget, uint64 bondTarget);
    event BondPosted(address indexed member);
    event RoundOpened(uint256 indexed round);
    event Submitted(address indexed member, uint256 indexed round);
    event RoundSettled(uint256 indexed round);
    event CycleComplete();
    event Withdrawn(address indexed member);
    event BondReclaimed(address indexed member);
    event BondingExpired(uint256 bondsPosted);
    event MemberAutoFilled(address indexed member, uint256 indexed round);
    event RoundAutoFilled(uint256 indexed round, uint256 count);
    event PotFullVerified(uint256 indexed round, bool potFull);
    event StandingProofGranted(address indexed member, address indexed verifier);
    event StandingPublishedToPassport(address indexed member, address indexed passport);

    error WrongPhase();
    error BadMemberCount();
    error DuplicateMember();
    error ZeroAddress();
    error NotMember();
    error AlreadyBonded();
    error AlreadySubmitted();
    error RoundNotReady();
    error ZeroTarget();
    error ZeroDuration();
    error DeadlineNotReached();
    error BondingDeadlinePassed();
    error RoundNotSettled();
    error TooManyAutoFills(uint256 missing);
    error UnauthorizedHandle();
    error BadHardeningConfig();
    error NotRelayer();
    event HardeningConfigured(uint16 maxDiscountBps, uint8 reserveShift, uint8 holdbackShift, uint8 earlyRoundGateCount);
    event StealthRecipientSet(address indexed member, address indexed recipient);
    event BatchDistributed(uint256 indexed round);
    event ReserveSwept(address indexed recipient);

    modifier onlyMember() {
        if (memberIndexPlusOne[msg.sender] == 0) revert NotMember();
        _;
    }

    /// @notice Create the circle once. 4-8 members, fixed contribution.
    /// @param token_ ERC-7984 token for withdrawals, or zero for ledger-only.
    /// @param roundDuration_ Seconds each round stays open before
    /// non-submitters are auto-filled (demo: ~120, production: days).
    /// @param bondDuration_ Seconds members have to post bonds before
    /// anyone may expireBonding() and unlock reclaim.
    /// @dev v2 ABI change: the two duration params are new, so every
    /// caller (bot-runner, demo-ui, factory) must pass them. Zero is
    /// REJECTED (ZeroDuration), never treated as "no deadline": the
    /// liveness guarantee must not be silently switch-off-able, and a
    /// zero would make every round instantly auto-fillable. Callers
    /// that want a relaxed circle pass a large duration explicitly.
    function createCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_
    ) external {
        if (phase != Phase.Setup) revert WrongPhase();
        if (members_.length < MIN_MEMBERS || members_.length > MAX_MEMBERS) revert BadMemberCount();
        if (contributionTarget_ == 0 || bondTarget_ == 0) revert ZeroTarget();
        if (roundDuration_ == 0 || bondDuration_ == 0) revert ZeroDuration();
        for (uint256 i = 0; i < members_.length; i++) {
            if (members_[i] == address(0)) revert ZeroAddress();
            if (memberIndexPlusOne[members_[i]] != 0) revert DuplicateMember();
            memberIndexPlusOne[members_[i]] = i + 1;
            members.push(members_[i]);
            _hasWon[members_[i]] = FHE.asEbool(false);
            FHE.allowThis(_hasWon[members_[i]]);
        }
        contributionTarget = contributionTarget_;
        bondTarget = bondTarget_;
        token = IConfidentialToken(token_);
        roundDuration = roundDuration_;
        bondDuration = bondDuration_;
        bondDeadline = block.timestamp + bondDuration_;
        circleCreator = msg.sender;
        phase = Phase.Bonding;
        emit CircleCreated(members_.length, contributionTarget_, bondTarget_);
    }

    /// @dev Shared tail of both postBond paths: once the last bond lands
    /// the circle goes Active and round 0's deadline starts ticking.
    function _afterBondPosted() internal {
        bondsPosted++;
        emit BondPosted(msg.sender);
        if (bondsPosted == members.length) {
            phase = Phase.Active;
            roundDeadline = block.timestamp + roundDuration;
            emit RoundOpened(0);
        }
    }

    /// @notice Bonding liveness escape hatch. If the bond deadline
    /// passes with bonds still missing, ANYONE may abort the circle:
    /// phase -> Aborted and every bonded/deposited member can
    /// reclaimBond() their bond + surplus deposit, then withdraw().
    /// No member funds stay trapped behind a member who never bonds.
    function expireBonding() external {
        if (phase != Phase.Bonding) revert WrongPhase();
        if (block.timestamp < bondDeadline) revert DeadlineNotReached();
        // bondsPosted == members.length would already be Active, so
        // reaching here in Bonding implies bonding is incomplete.
        phase = Phase.Aborted;
        emit BondingExpired(bondsPosted);
    }

    /// @notice Post your encrypted bond. Amount is never revealed; a bond
    /// below target simply auto-covers less. Posting is public, amount is not.
    function postBond(externalEuint64 encryptedBond, bytes calldata inputProof) external onlyMember {
        if (phase != Phase.Bonding) revert WrongPhase();
        if (block.timestamp >= bondDeadline) revert BondingDeadlinePassed();
        if (FHE.isInitialized(_bond[msg.sender])) revert AlreadyBonded();
        _bond[msg.sender] = FHE.fromExternal(encryptedBond, inputProof);
        FHE.allowThis(_bond[msg.sender]);
        FHE.allow(_bond[msg.sender], msg.sender); // own bond: self-decryptable
        _initialBond[msg.sender] = _bond[msg.sender]; // snapshot for cleanStanding
        FHE.allowThis(_initialBond[msg.sender]);
        FHE.allow(_initialBond[msg.sender], msg.sender);
        _afterBondPosted();
    }

    /// @notice Submit this round's encrypted contribution AND sealed
    /// discount bid in one transaction. Every member submits every round,
    /// zero bid allowed, so participation reveals nothing. Members who
    /// already won have their bid forced to zero homomorphically.
    function submit(
        externalEuint64 encryptedContribution,
        bytes calldata contributionProof,
        externalEuint64 encryptedBid,
        bytes calldata bidProof
    ) external onlyMember {
        if (phase != Phase.Active) revert WrongPhase();
        if (submittedThisRound[msg.sender]) revert AlreadySubmitted();

        _recordSubmission(
            msg.sender,
            FHE.fromExternal(encryptedContribution, contributionProof),
            FHE.fromExternal(encryptedBid, bidProof)
        );
    }

    function _recordSubmission(address member, euint64 paid, euint64 bid) internal {

        // Silent bond auto-cover: cap paid at target, pull exact shortfall
        // from bond (capped at bond balance), all homomorphically.
        euint64 target = FHE.asEuint64(contributionTarget);
        euint64 cappedPaid = FHE.min(paid, target);
        euint64 shortfall = FHE.sub(target, cappedPaid);
        euint64 cover = FHE.min(shortfall, _bond[member]);
        _bond[member] = FHE.sub(_bond[member], cover);
        FHE.allowThis(_bond[member]);
        FHE.allow(_bond[member], member);
        _roundContribution[member] = _slashHoldback(member, shortfall, cover, FHE.add(cappedPaid, cover));
        FHE.allowThis(_roundContribution[member]);

        // Eligibility: already-won members cannot win again. Encrypted, so
        // nobody learns who has won from the bid path.
        _roundBid[member] = FHE.select(_hasWon[member], FHE.asEuint64(0), _clampGateBid(member, bid));
        FHE.allowThis(_roundBid[member]);
        // NOTE: no member ACL on bids or contributions. Losing bids stay
        // sealed forever, including from their own submitter's later view
        // of the stored handle.

        submittedThisRound[member] = true;
        submissionsThisRound++;
        emit Submitted(member, currentRound);
    }

    /// @notice ERC-7984 receiver hook. Credits the ACTUAL transferred
    /// amount (silent-zero safe) to the sender's deposit balance.
    /// Members fund bond/contributions by confidentialTransferAndCall.
    function onConfidentialTransferReceived(
        address,
        address from,
        euint64 amount,
        bytes calldata
    ) external returns (ebool) {
        require(msg.sender == address(token), "only token");
        if (!FHE.isSenderAllowed(amount)) revert UnauthorizedHandle();
        _deposit[from] = FHE.isInitialized(_deposit[from]) ? FHE.add(_deposit[from], amount) : amount;
        FHE.allowThis(_deposit[from]);
        FHE.allow(_deposit[from], from);
        // ERC-7984: the token drives its refund select with this ebool,
        // so it needs transient ACL on the handle in this transaction.
        // (AjoTestToken ignores the return value, which hid this;
        // canonical cUSDCMock is expected to need it. Unproven live
        // until a canonical circle runs.)
        ebool ok = FHE.asEbool(true);
        FHE.allowTransient(ok, msg.sender);
        return ok;
    }

    /// @notice Post bond from deposit balance (real token path).
    function postBondFromDeposit() external onlyMember {
        if (phase != Phase.Bonding) revert WrongPhase();
        if (block.timestamp >= bondDeadline) revert BondingDeadlinePassed();
        if (FHE.isInitialized(_bond[msg.sender])) revert AlreadyBonded();
        euint64 dep = FHE.isInitialized(_deposit[msg.sender]) ? _deposit[msg.sender] : FHE.asEuint64(0);
        _bond[msg.sender] = FHE.min(dep, FHE.asEuint64(bondTarget));
        _deposit[msg.sender] = FHE.sub(dep, _bond[msg.sender]);
        FHE.allowThis(_bond[msg.sender]);
        FHE.allow(_bond[msg.sender], msg.sender);
        FHE.allowThis(_deposit[msg.sender]);
        FHE.allow(_deposit[msg.sender], msg.sender);
        _initialBond[msg.sender] = _bond[msg.sender]; // snapshot for cleanStanding
        FHE.allowThis(_initialBond[msg.sender]);
        FHE.allow(_initialBond[msg.sender], msg.sender);
        _afterBondPosted();
    }

    /// @notice Submit with contribution drawn from deposit balance.
    /// Only the sealed bid is an encrypted input; shortfall auto-cover
    /// from bond applies exactly as in submit().
    function submitFromDeposit(externalEuint64 encryptedBid, bytes calldata bidProof) external onlyMember {
        if (phase != Phase.Active) revert WrongPhase();
        if (submittedThisRound[msg.sender]) revert AlreadySubmitted();
        _recordSubmission(msg.sender, _paidFromDeposit(msg.sender), FHE.fromExternal(encryptedBid, bidProof));
    }

    /// @dev Draw up to the contribution target from a member's deposit
    /// balance, debiting the deposit. Shared by submitFromDeposit and
    /// deadline auto-fill so both use identical accounting.
    function _paidFromDeposit(address member) internal returns (euint64 paid) {
        euint64 dep = FHE.isInitialized(_deposit[member]) ? _deposit[member] : FHE.asEuint64(0);
        paid = FHE.min(dep, FHE.asEuint64(contributionTarget));
        _deposit[member] = FHE.sub(dep, paid);
        FHE.allowThis(_deposit[member]);
        FHE.allow(_deposit[member], member);
    }

    /// @dev Deadline auto-submit for a member who never submitted:
    /// contribution drawn from deposit first, exact shortfall silently
    /// auto-covered from bond inside _recordSubmission, bid = 0 (they
    /// cannot win a round they slept through). Same accounting path as
    /// a real submission; no new ledger logic.
    function _autoFill(address member) internal {
        _recordSubmission(member, _paidFromDeposit(member), FHE.asEuint64(0));
        emit MemberAutoFilled(member, currentRound);
    }

    /// @notice Permissionless single-member auto-fill after the round
    /// deadline. settleRound() also auto-fills everyone missing, but
    /// each fill adds FHE ops to that one transaction; splitting fills
    /// into separate autoFill() calls keeps settleRound's HCU bounded
    /// at large N (measured in test-forge). Anyone may call; the
    /// filled member's identity is already public via
    /// submittedThisRound, so this leaks nothing new.
    function autoFill(address member) external {
        if (phase != Phase.Active) revert WrongPhase();
        if (memberIndexPlusOne[member] == 0) revert NotMember();
        if (submittedThisRound[member]) revert AlreadySubmitted();
        if (block.timestamp < roundDeadline) revert DeadlineNotReached();
        _autoFill(member);
    }

    /// @notice Settle the round. Anyone may call. Before the round
    /// deadline every member must have submitted (early settle with
    /// submissions missing reverts RoundNotReady); at/after the
    /// deadline, non-submitters are auto-filled (deposit first, bond
    /// auto-cover, bid 0) so one silent member can never freeze the
    /// circle. Winner selection, payout and dividend all stay
    /// encrypted; the only public outputs are roundSettled and the
    /// potFull proof handle. A late real submission racing the
    /// deadline is fine: whichever transaction lands first wins, the
    /// other reverts AlreadySubmitted / settles normally.
    function settleRound() external {
        if (phase != Phase.Active) revert WrongPhase();
        uint256 n = members.length;
        if (submissionsThisRound != n) {
            if (block.timestamp < roundDeadline) revert RoundNotReady();
            uint256 missing = n - submissionsThisRound;
            // HCU guard (see MAX_SETTLE_AUTO_FILLS): pre-fill the
            // excess with autoFill(member), then settle.
            if (missing > MAX_SETTLE_AUTO_FILLS) revert TooManyAutoFills(missing);
            uint256 filled = 0;
            for (uint256 i = 0; i < n; i++) {
                if (!submittedThisRound[members[i]]) {
                    _autoFill(members[i]);
                    filled++;
                }
            }
            emit RoundAutoFilled(currentRound, filled);
        }

        // Pot and highest sealed bid with encrypted uniform random tie-breaking.
        // Only still-eligible members compete; equal bids (including all-zero
        // rounds) break via FHE.randEuint16() so seat order grants no advantage.
        euint64 pot = FHE.asEuint64(0);
        euint64 winningBid = FHE.asEuint64(0);
        euint16 winningRand = FHE.asEuint16(0);
        euint8 winnerIdx = FHE.asEuint8(0);
        ebool winnerFound = FHE.asEbool(false);
        for (uint256 i = 0; i < n; i++) {
            address m = members[i];
            pot = FHE.add(pot, _roundContribution[m]);
            ebool eligible = FHE.not(_hasWon[m]);
            euint64 bid = _roundBid[m];
            euint16 r = FHE.randEuint16();

            ebool firstEligible = FHE.and(FHE.not(winnerFound), eligible);
            ebool higherBid = FHE.gt(bid, winningBid);
            ebool tiedBetterRand = FHE.and(FHE.eq(bid, winningBid), FHE.gt(r, winningRand));
            ebool takesLead = FHE.and(eligible, FHE.or(firstEligible, FHE.or(higherBid, tiedBetterRand)));

            winnerFound = FHE.or(winnerFound, firstEligible);
            winningBid = FHE.select(takesLead, bid, winningBid);
            winningRand = FHE.select(takesLead, r, winningRand);
            winnerIdx = FHE.select(takesLead, FHE.asEuint8(uint8(i)), winnerIdx);
        }
        // A discount can never exceed the pot.
        winningBid = FHE.min(winningBid, pot);

        bool finalRound = currentRound == n - 1;
        (euint64 dividendShare, euint64 payout, euint64 hbAmt) = _computeSplits(pot, winningBid, n, finalRound);

        // Oblivious crediting: every member's handles update; only the
        // winner's claimable jumps, only non-winners accrue dividend.
        for (uint256 i = 0; i < n; i++) {
            address m = members[i];
            ebool isWinner = FHE.eq(winnerIdx, FHE.asEuint8(uint8(i)));

            euint64 claimDelta = FHE.select(isWinner, payout, FHE.asEuint64(0));
            if (holdbackShift > 0 && !finalRound) _creditHoldback(m, isWinner, hbAmt);
            _claimable[m] = FHE.isInitialized(_claimable[m])
                ? FHE.add(_claimable[m], claimDelta)
                : claimDelta;
            FHE.allowThis(_claimable[m]);
            FHE.allow(_claimable[m], m); // own balance: self-decryptable

            euint64 divDelta = FHE.select(isWinner, FHE.asEuint64(0), dividendShare);
            _accruedDividend[m] = FHE.isInitialized(_accruedDividend[m])
                ? FHE.add(_accruedDividend[m], divDelta)
                : divDelta;
            FHE.allowThis(_accruedDividend[m]);
            if (finalRound) {
                // Cycle-end unlock: aggregate only, rounds stay sealed.
                FHE.allow(_accruedDividend[m], m);
            }

            _hasWon[m] = FHE.or(_hasWon[m], isWinner);
            FHE.allowThis(_hasWon[m]);

            if (finalRound) {
                // cleanStanding, computed BEFORE reclaimBond zeroes the
                // bond: bond untouched by auto-cover AND initial bond
                // met the target. Equality alone would let a tiny bond
                // pass; the ge() term closes that. One encrypted bit:
                // zero-default history, nothing about bids or amounts.
                _cleanStanding[m] = FHE.and(
                    FHE.eq(_bond[m], _initialBond[m]),
                    FHE.ge(_initialBond[m], FHE.asEuint64(bondTarget))
                );
                FHE.allowThis(_cleanStanding[m]);
                FHE.allow(_cleanStanding[m], m); // member may self-decrypt
            }

            submittedThisRound[m] = false;
        }

        // Public proof: pot reached full target. Nothing else is public.
        ebool potFull = FHE.eq(pot, FHE.asEuint64(contributionTarget * uint64(n)));
        potFullProof[currentRound] = FHE.makePubliclyDecryptable(potFull);
        roundSettled[currentRound] = true;
        emit RoundSettled(currentRound);

        submissionsThisRound = 0;
        currentRound++;
        if (finalRound) {
            phase = Phase.Complete;
            emit CycleComplete();
        } else {
            roundDeadline = block.timestamp + roundDuration;
            emit RoundOpened(currentRound);
        }
    }

    /// @notice Verify a settled round's potFull cleartext ON-CHAIN.
    /// Anyone may publicly decrypt potFullProof[round] off-chain; this
    /// checks the KMS signatures over that cleartext via
    /// FHE.checkSignatures and records the outcome, so "the pot was
    /// full" becomes a contract-verified fact, not a UI claim.
    /// @param round Settled round index.
    /// @param abiEncodedClearValues ABI-encoded cleartext (bool) from
    /// the public-decryption result, exactly as the KMS signed it.
    /// @param decryptionProof KMS decryption proof / signatures.
    /// @dev Idempotent: once verified, later calls return silently
    /// without re-verifying or re-emitting (first caller pays gas;
    /// the recorded outcome can never change). Tampered cleartext or
    /// a proof for a different round/handle reverts
    /// InvalidKMSSignatures inside checkSignatures. Unsettled rounds
    /// revert RoundNotSettled before any signature check.
    function verifyPotFull(uint256 round, bytes calldata abiEncodedClearValues, bytes calldata decryptionProof)
        external
    {
        if (!roundSettled[round]) revert RoundNotSettled();
        if (potFullVerified[round]) return; // idempotent, outcome locked
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = ebool.unwrap(potFullProof[round]);
        FHE.checkSignatures(handles, abiEncodedClearValues, decryptionProof);
        bool outcome = abi.decode(abiEncodedClearValues, (bool));
        potFullVerified[round] = true;
        potFullOutcome[round] = outcome;
        emit PotFullVerified(round, outcome);
    }

    /// @notice Grant a verifier (lender, next circle) decrypt access to
    /// your cleanStanding bit: prove zero-default ajo history without
    /// revealing bids, shortfalls, payout round or dividend.
    /// @dev WARNING, permanent: FHE.allow in this ACL model is
    /// IRREVOCABLE. Granting is forever for that one boolean; there is
    /// no expiry and no un-grant. It reveals exactly one bit (clean or
    /// not) and nothing else. UI/docs must say so before a member
    /// signs this. Only after cycle Complete; verifier must be nonzero.
    function grantStandingProof(address verifier) external onlyMember {
        if (phase != Phase.Complete) revert WrongPhase();
        if (verifier == address(0)) revert ZeroAddress();
        FHE.allow(_cleanStanding[msg.sender], verifier);
        emit StandingProofGranted(msg.sender, verifier);
    }

    /// @notice Publish your encrypted cleanStanding bit to an isolated
    /// AjoCreditPassport contract for time-bounded, revocable Zama v0.14
    /// delegated user decryption without exposing claimableOf or bondOf.
    function publishStandingToPassport(address passport) external onlyMember {
        if (phase != Phase.Complete) revert WrongPhase();
        if (passport == address(0)) revert ZeroAddress();
        ebool standing = _cleanStanding[msg.sender];
        FHE.allowTransient(standing, passport);
        IAjoCreditPassport(passport).recordStanding(msg.sender, standing);
        emit StandingPublishedToPassport(msg.sender, passport);
    }

    /// @notice Withdraw an encrypted amount from claimable (+ unlocked
    /// dividend after cycle end). Over-withdrawal silently moves zero,
    /// mirroring ERC-7984 semantics so balances never leak via reverts.
    /// @dev If a token is wired, the actual transferred amount returned by
    /// the token is what leaves the ledger. Ledger-only mode just debits.
    function withdraw(externalEuint64 encryptedAmount, bytes calldata inputProof) external onlyMember {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 available = _available(msg.sender);
        euint64 moved = FHE.select(FHE.le(amount, available), amount, FHE.asEuint64(0));

        if (address(token) != address(0)) {
            FHE.allowTransient(moved, address(token));
            moved = token.confidentialTransfer(_payoutTarget(msg.sender), moved); // actual amount
        }
        _debit(msg.sender, moved);
        emit Withdrawn(msg.sender);
    }

    /// @notice After the cycle (Complete) or a bonding abort
    /// (Aborted), move remaining bond AND any surplus deposit back to
    /// claimable. Surplus = deposits above bondTarget + n *
    /// contributionTarget (or leftovers from auto-cover, or everything
    /// deposited into an aborted circle); without this sweep they
    /// would stay locked in _deposit forever. Both source balances
    /// are zeroed in the same transaction, so a second reclaim moves
    /// zero and nothing can be double-spent. Withdraw the swept
    /// amount via withdraw() after. Never touches _cleanStanding.
    function reclaimBond() external onlyMember {
        if (phase != Phase.Complete && phase != Phase.Aborted) revert WrongPhase();
        euint64 claim = FHE.isInitialized(_claimable[msg.sender])
            ? _claimable[msg.sender]
            : FHE.asEuint64(0);
        euint64 bond = FHE.isInitialized(_bond[msg.sender]) ? _bond[msg.sender] : FHE.asEuint64(0);
        euint64 surplus = FHE.isInitialized(_deposit[msg.sender])
            ? _deposit[msg.sender]
            : FHE.asEuint64(0);
        _claimable[msg.sender] = FHE.add(FHE.add(claim, bond), _sweepHoldback(msg.sender, surplus));
        FHE.allowThis(_claimable[msg.sender]);
        FHE.allow(_claimable[msg.sender], msg.sender);
        _bond[msg.sender] = FHE.asEuint64(0);
        FHE.allowThis(_bond[msg.sender]);
        FHE.allow(_bond[msg.sender], msg.sender);
        _deposit[msg.sender] = FHE.asEuint64(0);
        FHE.allowThis(_deposit[msg.sender]);
        FHE.allow(_deposit[msg.sender], msg.sender);
        emit BondReclaimed(msg.sender);
    }

    function _available(address m) internal returns (euint64) {
        euint64 avail = FHE.isInitialized(_claimable[m]) ? _claimable[m] : FHE.asEuint64(0);
        if (phase == Phase.Complete && FHE.isInitialized(_accruedDividend[m])) {
            avail = FHE.add(avail, _accruedDividend[m]);
        }
        return avail;
    }

    function _debit(address m, euint64 moved) internal {
        // Debit claimable first, then unlocked dividend. Homomorphic, so
        // the split never leaks.
        euint64 claim = FHE.isInitialized(_claimable[m]) ? _claimable[m] : FHE.asEuint64(0);
        euint64 fromClaim = FHE.min(moved, claim);
        _claimable[m] = FHE.sub(claim, fromClaim);
        FHE.allowThis(_claimable[m]);
        FHE.allow(_claimable[m], m);
        if (phase == Phase.Complete && FHE.isInitialized(_accruedDividend[m])) {
            _accruedDividend[m] = FHE.sub(_accruedDividend[m], FHE.sub(moved, fromClaim));
            FHE.allowThis(_accruedDividend[m]);
            FHE.allow(_accruedDividend[m], m);
        }
    }

    // ---- Encrypted handle getters (ciphertext only; ACL decides reads) ----
    function bondOf(address m) external view returns (euint64) {
        return _bond[m];
    }

    function claimableOf(address m) external view returns (euint64) {
        return _claimable[m];
    }

    function accruedDividendOf(address m) external view returns (euint64) {
        return _accruedDividend[m];
    }

    function depositOf(address m) external view returns (euint64) {
        return _deposit[m];
    }

    function initialBondOf(address m) external view returns (euint64) {
        return _initialBond[m];
    }

    /// @notice Encrypted cleanStanding bit; meaningful only after
    /// Complete (uninitialized handle before final settle). Member is
    /// ACL-allowed at compute time; verifiers only via
    /// grantStandingProof (permanent, see warning there).
    function cleanStandingOf(address m) external view returns (ebool) {
        return _cleanStanding[m];
    }

    function memberCount() external view returns (uint256) {
        return members.length;
    }

    function _slashHoldback(address m, euint64 sf, euint64 cov, euint64 tot) internal returns (euint64) {
        if (holdbackShift > 0 && FHE.isInitialized(_holdback[m])) {
            euint64 hb = FHE.min(FHE.sub(sf, cov), _holdback[m]);
            _holdback[m] = FHE.sub(_holdback[m], hb);
            FHE.allowThis(_holdback[m]);
            FHE.allow(_holdback[m], m);
            return FHE.add(tot, hb);
        }
        return tot;
    }

    function _clampGateBid(address m, euint64 bid) internal returns (euint64) {
        if (maxDiscountBps > 0) {
            uint64 cap = uint64((uint256(contributionTarget) * members.length * maxDiscountBps) / 10_000);
            bid = FHE.min(bid, FHE.asEuint64(cap));
        }
        if (passportGate != address(0) && currentRound < earlyRoundGateCount
            && !IAjoCreditPassport(passportGate).hasRecorded(passportGateCircle, m)) return FHE.asEuint64(0);
        return bid;
    }

    function _computeSplits(euint64 pot, euint64 wb, uint256 n, bool fin)
        internal returns (euint64 divS, euint64 netP, euint64 hbA)
    {
        euint64 dist = wb;
        if (reserveShift > 0) {
            euint64 rs = FHE.shr(wb, reserveShift);
            dist = FHE.sub(wb, rs);
            _reservePool = FHE.isInitialized(_reservePool) ? FHE.add(_reservePool, rs) : rs;
            FHE.allowThis(_reservePool);
        }
        euint64 basePayout = FHE.sub(pot, wb);
        divS = FHE.div(dist, uint64(n - 1));
        netP = FHE.add(basePayout, FHE.sub(dist, FHE.mul(divS, uint64(n - 1))));
        if (holdbackShift > 0 && !fin) {
            hbA = FHE.shr(basePayout, holdbackShift);
            netP = FHE.sub(netP, hbA);
        }
    }

    function _creditHoldback(address m, ebool win, euint64 hbA) internal {
        euint64 d = FHE.select(win, hbA, FHE.asEuint64(0));
        _holdback[m] = FHE.isInitialized(_holdback[m]) ? FHE.add(_holdback[m], d) : d;
        FHE.allowThis(_holdback[m]);
        FHE.allow(_holdback[m], m);
    }

    function _payoutTarget(address m) internal view returns (address) {
        return stealthRecipient[m] != address(0) ? stealthRecipient[m] : m;
    }

    function _sweepHoldback(address m, euint64 sur) internal returns (euint64) {
        if (!FHE.isInitialized(_holdback[m])) return sur;
        euint64 out = FHE.add(sur, _holdback[m]);
        _holdback[m] = FHE.asEuint64(0);
        FHE.allowThis(_holdback[m]);
        FHE.allow(_holdback[m], m);
        return out;
    }

    function configureHardening(
        uint16 maxDisc, uint8 res, uint8 hb, uint8 gateCnt, address pGate, address pCircle, address relayer, address resRecipient
    ) external {
        if (phase != Phase.Bonding || bondsPosted != 0) revert WrongPhase();
        if (msg.sender != circleCreator && memberIndexPlusOne[msg.sender] == 0) revert NotMember();
        if (maxDisc > 5_000 || res > 6 || hb > 6 || (res > 0 && resRecipient == address(0))) revert BadHardeningConfig();
        maxDiscountBps = maxDisc; reserveShift = res; holdbackShift = hb; earlyRoundGateCount = gateCnt;
        passportGate = pGate; passportGateCircle = pCircle; authorizedRelayer = relayer; reserveRecipient = resRecipient;
        emit HardeningConfigured(maxDisc, res, hb, gateCnt);
    }

    function setStealthRecipient(address r) external onlyMember {
        stealthRecipient[msg.sender] = r;
        emit StealthRecipientSet(msg.sender, r);
    }

    function submitRelayed(address member, euint64 bid) external {
        if (msg.sender != authorizedRelayer || authorizedRelayer == address(0)) revert NotRelayer();
        if (phase != Phase.Active) revert WrongPhase();
        if (memberIndexPlusOne[member] == 0) revert NotMember();
        if (submittedThisRound[member]) revert AlreadySubmitted();
        if (!FHE.isSenderAllowed(bid)) revert UnauthorizedHandle();
        _recordSubmission(member, _paidFromDeposit(member), bid);
    }

    function distributeRoundBatch() external {
        if (phase != Phase.Active && phase != Phase.Complete) revert WrongPhase();
        for (uint256 i = 0; i < members.length; i++) {
            address m = members[i];
            euint64 avail = _available(m);
            euint64 moved = avail;
            if (address(token) != address(0)) {
                FHE.allowTransient(avail, address(token));
                moved = token.confidentialTransfer(_payoutTarget(m), avail);
            }
            _debit(m, moved);
        }
        emit BatchDistributed(currentRound);
    }

    function sweepReserve() external returns (euint64 swept) {
        if (phase != Phase.Complete) revert WrongPhase();
        if (reserveRecipient == address(0) || !FHE.isInitialized(_reservePool)) return FHE.asEuint64(0);
        swept = _reservePool;
        _reservePool = FHE.asEuint64(0);
        FHE.allowThis(_reservePool);
        if (address(token) != address(0)) {
            FHE.allowTransient(swept, address(token));
            swept = token.confidentialTransfer(reserveRecipient, swept);
        } else { FHE.allow(swept, reserveRecipient); }
        emit ReserveSwept(reserveRecipient);
    }

    function holdbackOf(address m) external view returns (euint64) { return _holdback[m]; }
    function reservePool() external view returns (euint64) { return _reservePool; }
}
