// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface IAjoShieldFactoryRegistry {
    function isCircle(address ajo) external view returns (bool);
}

/// @title AjoCreditPassport — isolated Zama v0.14 delegated credit proof vault.
/// @notice Stores ONLY each member's encrypted `cleanStanding` bit per completed
/// AjoShield circle on a dedicated contract address. Because Zama v0.14 ACL
/// user-decryption delegations are scoped per `(delegatorEOA, delegate, contractAddress)`,
/// isolating `cleanStanding` here lets a member call
/// `IACL(acl).delegateForUserDecryption(lender, address(passport), expiry)`
/// (time-bounded and revocable) without granting that lender decryption access
/// to `claimableOf`, `bondOf`, or `depositOf` on `AjoShield`.
contract AjoCreditPassport is ZamaBscConfig {
    address public immutable factory;

    mapping(address => mapping(address => ebool)) private _standing;
    mapping(address => mapping(address => bool)) public hasRecorded;

    event StandingRecorded(address indexed circle, address indexed member);

    error ZeroAddress();
    error NotRegisteredCircle(address caller);
    error UnauthorizedHandle();

    constructor(address factory_) {
        if (factory_ == address(0)) revert ZeroAddress();
        factory = factory_;
    }

    /// @notice Record a member's encrypted `cleanStanding` bit from a
    /// factory-registered AjoShield circle.
    /// @dev Enforces both circle provenance (`factory.isCircle(msg.sender)`)
    /// and handle-injection defense (`FHE.isSenderAllowed(standing)`).
    function recordStanding(address member, ebool standing) external {
        if (!IAjoShieldFactoryRegistry(factory).isCircle(msg.sender)) {
            revert NotRegisteredCircle(msg.sender);
        }
        if (member == address(0)) revert ZeroAddress();
        if (!FHE.isSenderAllowed(standing)) revert UnauthorizedHandle();

        _standing[msg.sender][member] = standing;
        hasRecorded[msg.sender][member] = true;
        FHE.allowThis(standing);
        FHE.allow(standing, member);

        emit StandingRecorded(msg.sender, member);
    }

    /// @notice Encrypted cleanStanding handle for `(circle, member)`.
    function standingOf(address circle, address member) external view returns (ebool) {
        return _standing[circle][member];
    }

    /// @notice Active Zama v0.14 user-decryption delegation expiry timestamp
    /// for `(member, verifier)` on this passport (0 if none).
    function delegationExpiry(address member, address verifier) external view returns (uint64) {
        return FHE.getDelegatedUserDecryptionExpirationDate(member, verifier, address(this));
    }
}
