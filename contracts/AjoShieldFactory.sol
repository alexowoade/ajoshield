// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AjoShield} from "./AjoShield.sol";

interface IConfidentialTokenWrappersRegistry {
    function isConfidentialTokenValid(address confidentialTokenAddress) external view returns (bool);
}

/// @title AjoShieldFactory — one fresh AjoShield per circle, with registry.
/// @notice UX/registry layer only: each circle is a full, independent
/// AjoShield deployment (no proxies/clones, so ZamaBscConfig constructor
/// wiring runs per circle exactly as a direct deploy). The factory
/// holds no funds and has no admin powers over created circles; after
/// createCircle returns, members interact with the circle directly.
/// @dev Queries Zama's canonical ConfidentialTokenWrappersRegistry on BSC
/// testnet (chain 97) to flag canonical ERC-7984 wrappers on-chain and
/// provides `createCanonicalCircle` for strict registry-gated deployments.
contract AjoShieldFactory {
    address public constant BSC_TESTNET_WRAPPERS_REGISTRY = 0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43;

    address[] public circles;
    mapping(address => bool) public isCircle;
    mapping(address => bool) public isCanonicalCircle;

    event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members);
    event CircleTokenVerified(uint256 indexed id, address indexed ajo, address indexed token, bool isCanonicalWrapper);

    error TokenNotCanonical(address token);

    /// @notice Active Zama ConfidentialTokenWrappersRegistry for this chain
    /// (address(0) on local/unconfigured chains; virtual for Foundry tests).
    function wrappersRegistry() public view virtual returns (address) {
        return block.chainid == 97 ? BSC_TESTNET_WRAPPERS_REGISTRY : address(0);
    }

    /// @notice Returns true iff `token_` is currently registered and unrevoked
    /// in the network's ConfidentialTokenWrappersRegistry.
    function isCanonicalToken(address token_) public view returns (bool) {
        address reg = wrappersRegistry();
        if (reg == address(0) || token_ == address(0) || reg.code.length == 0) {
            return false;
        }
        try IConfidentialTokenWrappersRegistry(reg).isConfidentialTokenValid(token_) returns (bool valid) {
            return valid;
        } catch {
            return false;
        }
    }

    /// @notice Deploy a fresh AjoShield and create the circle on it.
    /// @dev Accepts either a canonical ERC-7984 wrapper (e.g. cUSDCMock) or a
    /// demo faucet token, recording canonical registry status on-chain.
    function createCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_
    ) external returns (uint256 id, address ajo) {
        bool canonical = isCanonicalToken(token_);
        return _deployCircle(members_, contributionTarget_, bondTarget_, token_, roundDuration_, bondDuration_, canonical);
    }

    /// @notice Strict mainnet-ready entry point: reverts unless `token_` is an
    /// active, unrevoked wrapper in Zama's ConfidentialTokenWrappersRegistry.
    function createCanonicalCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_
    ) external returns (uint256 id, address ajo) {
        if (!isCanonicalToken(token_)) revert TokenNotCanonical(token_);
        return _deployCircle(members_, contributionTarget_, bondTarget_, token_, roundDuration_, bondDuration_, true);
    }

    function _deployCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_,
        bool canonical
    ) internal returns (uint256 id, address ajo) {
        AjoShield shield = new AjoShield();
        shield.createCircle(members_, contributionTarget_, bondTarget_, token_, roundDuration_, bondDuration_);
        ajo = address(shield);
        id = circles.length;
        circles.push(ajo);
        isCircle[ajo] = true;
        isCanonicalCircle[ajo] = canonical;
        emit CircleCreated(id, ajo, token_, members_);
        emit CircleTokenVerified(id, ajo, token_, canonical);
    }

    struct HardeningParams {
        uint16 maxDiscountBps;
        uint8 reserveShift;
        uint8 holdbackShift;
        uint8 earlyRoundGateCount;
        address passportGate;
        address passportGateCircle;
        address authorizedRelayer;
        address reserveRecipient;
    }

    function createHardenedCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_,
        bool requireCanonical_,
        HardeningParams calldata hp
    ) external returns (uint256 id, address ajo) {
        bool canonical = isCanonicalToken(token_);
        if (requireCanonical_ && !canonical) revert TokenNotCanonical(token_);
        (id, ajo) = _deployCircle(members_, contributionTarget_, bondTarget_, token_, roundDuration_, bondDuration_, canonical);
        AjoShield(ajo).configureHardening(
            hp.maxDiscountBps, hp.reserveShift, hp.holdbackShift, hp.earlyRoundGateCount,
            hp.passportGate, hp.passportGateCircle, hp.authorizedRelayer, hp.reserveRecipient
        );
    }

    function circleCount() external view returns (uint256) {
        return circles.length;
    }

    function circleAt(uint256 id) external view returns (address) {
        return circles[id];
    }
}
