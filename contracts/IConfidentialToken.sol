// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title Minimal ERC-7984 confidential token seam for AjoShield.
/// @notice ERC-7984 transfers do NOT revert on insufficient balance: they
/// silently transfer zero. Callers must use the returned `transferred`
/// handle (the amount that actually moved), never the requested amount.
/// @dev TODO(22 Dec workshop): confirm canonical BSC testnet (97)
/// ERC7984ERC20Wrapper / cUSDT addresses before wiring a real token.
/// No address is hardcoded anywhere in this repo yet.
interface IConfidentialToken {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);

    function confidentialTransferFrom(
        address from,
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred);

    function confidentialBalanceOf(address account) external view returns (euint64);
}
