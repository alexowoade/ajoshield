// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface IAjoShieldRelayed {
    function currentRound() external view returns (uint256);
    function submitRelayed(address member, euint64 bid) external;
    function circleCreator() external view returns (address);
    function memberIndexPlusOne(address member) external view returns (uint256);
    function bondsPosted() external view returns (uint256);
    function phase() external view returns (uint8);
}

interface IZkMembershipVerifier {
    function verifyMembership(bytes32 root, uint256 nullifierHash, bytes calldata proof) external view returns (bool);
}

/// @title AjoShieldRelayer - Batched EIP-712 bid relayer and ZK membership gateway.
/// @notice Isolates EIP-712 signature verification and optional Groth16/Semaphore
/// membership checks from AjoShield so AjoShieldFactory stays under EIP-170.
contract AjoShieldRelayer is ZamaBscConfig {
    struct RelayedBid {
        address member;
        externalEuint64 encryptedBid;
        bytes bidProof;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    bytes32 private constant _DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant _BID_TYPEHASH =
        keccak256("RelayedBid(address ajo,address member,uint256 round,uint256 nonce,bytes32 bidHandle,uint256 deadline)");

    mapping(address => mapping(address => uint256)) public relayNonce;
    mapping(address => address) public zkVerifierOf;
    mapping(address => bytes32) public membershipRootOf;
    mapping(address => mapping(uint256 => bool)) public zkNullifierUsed;

    event ZkMembershipConfigured(address indexed ajo, address indexed verifier, bytes32 root);
    event RelayedBatchSubmitted(address indexed ajo, uint256 indexed round, uint256 count);
    event ZkBidSubmitted(address indexed ajo, uint256 indexed round, uint256 indexed nullifierHash);

    error NotCircleCreator();
    error WrongPhase();
    error SignatureExpired();
    error InvalidSignature();
    error ZkNotConfigured();
    error NullifierUsed();
    error InvalidZkProof();

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(_DOMAIN_TYPEHASH, keccak256("AjoShieldRelayer"), keccak256("3"), block.chainid, address(this))
        );
    }

    function configureZk(address ajo, address verifier, bytes32 root) external {
        IAjoShieldRelayed c = IAjoShieldRelayed(ajo);
        if (msg.sender != c.circleCreator() && c.memberIndexPlusOne(msg.sender) == 0) revert NotCircleCreator();
        if (c.phase() != 1 || c.bondsPosted() != 0) revert WrongPhase();
        zkVerifierOf[ajo] = verifier;
        membershipRootOf[ajo] = root;
        emit ZkMembershipConfigured(ajo, verifier, root);
    }

    /// @notice Submit EIP-712 signed encrypted bids for multiple members in one atomic tx.
    function submitRelayedBidsBatch(address ajo, RelayedBid[] calldata bids) external {
        uint256 round = IAjoShieldRelayed(ajo).currentRound();
        bytes32 ds = domainSeparator();
        for (uint256 i = 0; i < bids.length; i++) {
            RelayedBid calldata b = bids[i];
            if (block.timestamp > b.deadline) revert SignatureExpired();
            bytes32 sh = keccak256(
                abi.encode(_BID_TYPEHASH, ajo, b.member, round, relayNonce[ajo][b.member], externalEuint64.unwrap(b.encryptedBid), b.deadline)
            );
            address signer = ecrecover(keccak256(abi.encodePacked("\x19\x01", ds, sh)), b.v, b.r, b.s);
            if (signer == address(0) || signer != b.member) revert InvalidSignature();
            relayNonce[ajo][b.member]++;
            euint64 bid = FHE.fromExternal(b.encryptedBid, b.bidProof);
            FHE.allowTransient(bid, ajo);
            IAjoShieldRelayed(ajo).submitRelayed(b.member, bid);
        }
        emit RelayedBatchSubmitted(ajo, round, bids.length);
    }

    /// @notice Submit an encrypted bid backed by a Groth16/Semaphore membership proof.
    function submitWithZkMembership(
        address ajo,
        address member,
        externalEuint64 encryptedBid,
        bytes calldata bidProof,
        uint256 nullifierHash,
        bytes calldata zkProof
    ) external {
        address verifier = zkVerifierOf[ajo];
        if (verifier == address(0)) revert ZkNotConfigured();
        if (zkNullifierUsed[ajo][nullifierHash]) revert NullifierUsed();
        if (!IZkMembershipVerifier(verifier).verifyMembership(membershipRootOf[ajo], nullifierHash, zkProof)) {
            revert InvalidZkProof();
        }
        zkNullifierUsed[ajo][nullifierHash] = true;
        euint64 bid = FHE.fromExternal(encryptedBid, bidProof);
        FHE.allowTransient(bid, ajo);
        IAjoShieldRelayed(ajo).submitRelayed(member, bid);
        emit ZkBidSubmitted(ajo, IAjoShieldRelayed(ajo).currentRound(), nullifierHash);
    }
}
