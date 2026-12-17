// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AjoShield} from "./AjoShield.sol";

/// @title AjoShieldFactory — one fresh AjoShield per circle, with registry.
/// @notice UX/registry layer only: each circle is a full, independent
/// AjoShield deployment (no proxies/clones, so ZamaBscConfig constructor
/// wiring runs per circle exactly as a direct deploy). The factory
/// holds no funds and has no admin powers over created circles; after
/// createCircle returns, members interact with the circle directly.
/// @dev Deployed size/gas are measured in tests (factory embeds the
/// AjoShield creation code). Token choice is per-circle: pass the
/// canonical BSC testnet cUSDCMock
/// 0xbD875FBC6048461f703691793049Da082CeF9e78 for the canonical mode or
/// the faucet AjoTestToken for zero-friction demos. NEVER pass
/// 0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639: that is Sepolia and has
/// zero code on BSC testnet (chain 97).
contract AjoShieldFactory {
    address[] public circles;
    mapping(address => bool) public isCircle;

    event CircleCreated(uint256 indexed id, address indexed ajo, address indexed token, address[] members);

    /// @notice Deploy a fresh AjoShield and create the circle on it.
    /// @dev Passthrough of AjoShield.createCircle, including the v2
    /// round/bond durations (zero durations revert in the child, which
    /// reverts this whole call, so no half-created circle registers).
    /// @return id Registry index of the new circle.
    /// @return ajo Address of the deployed AjoShield.
    function createCircle(
        address[] calldata members_,
        uint64 contributionTarget_,
        uint64 bondTarget_,
        address token_,
        uint64 roundDuration_,
        uint64 bondDuration_
    ) external returns (uint256 id, address ajo) {
        AjoShield shield = new AjoShield();
        shield.createCircle(members_, contributionTarget_, bondTarget_, token_, roundDuration_, bondDuration_);
        ajo = address(shield);
        id = circles.length;
        circles.push(ajo);
        isCircle[ajo] = true;
        emit CircleCreated(id, ajo, token_, members_);
    }

    function circleCount() external view returns (uint256) {
        return circles.length;
    }

    function circleAt(uint256 id) external view returns (address) {
        return circles[id];
    }
}
