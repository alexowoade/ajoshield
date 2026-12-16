// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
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
/// @dev First slice: encrypted accounting ledger. Real ERC-7984 token
/// movement is isolated behind IConfidentialToken; when `token` is unset
/// the contract runs ledger-only (local tests). Deposits via
/// confidentialTransferFrom + actual-transferred-amount accounting are the
/// next slice, after canonical BSC testnet wrapper addresses are
/// confirmed at the 22 Dec Zama workshop. Nothing here is deployed.
contract AjoShield is ZamaBscConfig, IERC7984Receiver {
    enum Phase {
        Setup, // circle not created yet
        Bonding, // members post encrypted bonds
        Active, // rounds running
        Complete // all rounds settled, dividends unlocked
    }

    uint8 public constant MIN_MEMBERS = 4;
    uint8 public constant MAX_MEMBERS = 8;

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

    event CircleCreated(uint256 memberCount, uint64 contributionTarget, uint64 bondTarget);
    event BondPosted(address indexed member);
    event RoundOpened(uint256 indexed round);
    event Submitted(address indexed member, uint256 indexed round);
    event RoundSettled(uint256 indexed round);
    event CycleComplete();
    event Withdrawn(address indexed member);
    event BondReclaimed(address indexed member);

    error WrongPhase();
    error BadMemberCount();
    error DuplicateMember();
    error ZeroAddress();
    error NotMember();
    error AlreadyBonded();
    error AlreadySubmitted();
    error RoundNotReady();
    error ZeroTarget();

    modifier onlyMember() {
        if (memberIndexPlusOne[msg.sender] == 0) revert NotMember();
        _;
    }

    /// @notice Create the circle once. 4-8 members, fixed contribution.
    /// @param token_ ERC-7984 token for withdrawals, or zero for ledger-only.
    function createCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_
    ) external {
        if (phase != Phase.Setup) revert WrongPhase();
        if (members_.length < MIN_MEMBERS || members_.length > MAX_MEMBERS) revert BadMemberCount();
        if (contributionTarget_ == 0 || bondTarget_ == 0) revert ZeroTarget();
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
        phase = Phase.Bonding;
        emit CircleCreated(members_.length, contributionTarget_, bondTarget_);
    }

    /// @notice Post your encrypted bond. Amount is never revealed; a bond
    /// below target simply auto-covers less. Posting is public, amount is not.
    function postBond(externalEuint64 encryptedBond, bytes calldata inputProof) external onlyMember {
        if (phase != Phase.Bonding) revert WrongPhase();
        if (FHE.isInitialized(_bond[msg.sender])) revert AlreadyBonded();
        _bond[msg.sender] = FHE.fromExternal(encryptedBond, inputProof);
        FHE.allowThis(_bond[msg.sender]);
        FHE.allow(_bond[msg.sender], msg.sender); // own bond: self-decryptable
        bondsPosted++;
        emit BondPosted(msg.sender);
        if (bondsPosted == members.length) {
            phase = Phase.Active;
            emit RoundOpened(0);
        }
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
        _roundContribution[member] = FHE.add(cappedPaid, cover);
        FHE.allowThis(_roundContribution[member]);

        // Eligibility: already-won members cannot win again. Encrypted, so
        // nobody learns who has won from the bid path.
        _roundBid[member] = FHE.select(_hasWon[member], FHE.asEuint64(0), bid);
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
        _deposit[from] = FHE.isInitialized(_deposit[from]) ? FHE.add(_deposit[from], amount) : amount;
        FHE.allowThis(_deposit[from]);
        FHE.allow(_deposit[from], from);
        return FHE.asEbool(true);
    }

    /// @notice Post bond from deposit balance (real token path).
    function postBondFromDeposit() external onlyMember {
        if (phase != Phase.Bonding) revert WrongPhase();
        if (FHE.isInitialized(_bond[msg.sender])) revert AlreadyBonded();
        euint64 dep = FHE.isInitialized(_deposit[msg.sender]) ? _deposit[msg.sender] : FHE.asEuint64(0);
        _bond[msg.sender] = FHE.min(dep, FHE.asEuint64(bondTarget));
        _deposit[msg.sender] = FHE.sub(dep, _bond[msg.sender]);
        FHE.allowThis(_bond[msg.sender]);
        FHE.allow(_bond[msg.sender], msg.sender);
        FHE.allowThis(_deposit[msg.sender]);
        FHE.allow(_deposit[msg.sender], msg.sender);
        bondsPosted++;
        emit BondPosted(msg.sender);
        if (bondsPosted == members.length) {
            phase = Phase.Active;
            emit RoundOpened(0);
        }
    }

    /// @notice Submit with contribution drawn from deposit balance.
    /// Only the sealed bid is an encrypted input; shortfall auto-cover
    /// from bond applies exactly as in submit().
    function submitFromDeposit(externalEuint64 encryptedBid, bytes calldata bidProof) external onlyMember {
        if (phase != Phase.Active) revert WrongPhase();
        if (submittedThisRound[msg.sender]) revert AlreadySubmitted();
        euint64 dep = FHE.isInitialized(_deposit[msg.sender]) ? _deposit[msg.sender] : FHE.asEuint64(0);
        euint64 paid = FHE.min(dep, FHE.asEuint64(contributionTarget));
        _deposit[msg.sender] = FHE.sub(dep, paid);
        FHE.allowThis(_deposit[msg.sender]);
        FHE.allow(_deposit[msg.sender], msg.sender);
        _recordSubmission(msg.sender, paid, FHE.fromExternal(encryptedBid, bidProof));
    }

    /// @notice Settle the round once everyone submitted. Anyone may call.
    /// Winner selection, payout and dividend all stay encrypted; the only
    /// public outputs are roundSettled and the potFull proof handle.
    function settleRound() external {
        if (phase != Phase.Active) revert WrongPhase();
        if (submissionsThisRound != members.length) revert RoundNotReady();
        uint256 n = members.length;

        // Pot and highest sealed bid (ties: earliest member wins).
        euint64 pot = FHE.asEuint64(0);
        euint64 winningBid = FHE.asEuint64(0);
        euint8 winnerIdx = FHE.asEuint8(0);
        ebool winnerFound = FHE.asEbool(false);
        for (uint256 i = 0; i < n; i++) {
            pot = FHE.add(pot, _roundContribution[members[i]]);
            // Default winner: first still-eligible member, so an all-zero
            // bid round rotates fairly instead of repeating member 0.
            ebool firstEligible = FHE.and(FHE.not(winnerFound), FHE.not(_hasWon[members[i]]));
            winnerIdx = FHE.select(firstEligible, FHE.asEuint8(uint8(i)), winnerIdx);
            winnerFound = FHE.or(winnerFound, firstEligible);
            ebool higher = FHE.gt(_roundBid[members[i]], winningBid);
            winningBid = FHE.select(higher, _roundBid[members[i]], winningBid);
            winnerIdx = FHE.select(higher, FHE.asEuint8(uint8(i)), winnerIdx);
        }
        // A discount can never exceed the pot.
        winningBid = FHE.min(winningBid, pot);

        euint64 dividendShare = FHE.div(winningBid, uint64(n - 1)); // plaintext divisor
        euint64 remainder = FHE.sub(winningBid, FHE.mul(dividendShare, FHE.asEuint64(uint64(n - 1))));
        euint64 payout = FHE.add(FHE.sub(pot, winningBid), remainder);

        bool finalRound = currentRound == n - 1;

        // Oblivious crediting: every member's handles update; only the
        // winner's claimable jumps, only non-winners accrue dividend.
        for (uint256 i = 0; i < n; i++) {
            address m = members[i];
            ebool isWinner = FHE.eq(winnerIdx, FHE.asEuint8(uint8(i)));

            euint64 claimDelta = FHE.select(isWinner, payout, FHE.asEuint64(0));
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
            emit RoundOpened(currentRound);
        }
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
            moved = token.confidentialTransfer(msg.sender, moved); // actual amount
        }
        _debit(msg.sender, moved);
        emit Withdrawn(msg.sender);
    }

    /// @notice After the cycle, move remaining bond AND any surplus
    /// deposit back to claimable. Surplus = deposits above
    /// bondTarget + n * contributionTarget (or leftovers from
    /// auto-cover); without this sweep they would stay locked in
    /// _deposit forever. Both source balances are zeroed in the same
    /// transaction, so a second reclaim moves zero and nothing can be
    /// double-spent. Withdraw the swept amount via withdraw() after.
    function reclaimBond() external onlyMember {
        if (phase != Phase.Complete) revert WrongPhase();
        euint64 claim = FHE.isInitialized(_claimable[msg.sender])
            ? _claimable[msg.sender]
            : FHE.asEuint64(0);
        euint64 bond = FHE.isInitialized(_bond[msg.sender]) ? _bond[msg.sender] : FHE.asEuint64(0);
        euint64 surplus = FHE.isInitialized(_deposit[msg.sender])
            ? _deposit[msg.sender]
            : FHE.asEuint64(0);
        _claimable[msg.sender] = FHE.add(FHE.add(claim, bond), surplus);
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

    function memberCount() external view returns (uint256) {
        return members.length;
    }
}
