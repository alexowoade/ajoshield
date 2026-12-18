// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Receiver hook for confidentialTransferAndCall (ERC-7984 style).
interface IERC7984Receiver {
    function onConfidentialTransferReceived(
        address operator,
        address from,
        euint64 amount,
        bytes calldata data
    ) external returns (ebool);
}

/// @title AjoTestToken — judge faucet token for AjoShield demos.
/// @notice Minimal ERC-7984-interface confidential token written directly
/// on the FHE library. Why not OpenZeppelin confidential-contracts?
/// Checked 16 Dec 2026: latest OpenZeppelin confidential-contracts
/// 0.5.3 peer-depends on fhevm-solidity 0.11.1, incompatible with the
/// resolved fhevm-solidity 0.14.9 that carries ZamaBscConfig. This token
/// implements the ERC-7984 surface AjoShield uses, with the standard's
/// silent-zero semantics: insufficient balance transfers zero, never
/// reverts, and the returned handle is the amount that actually moved.
/// TEST TOKEN ONLY: faucetMint is open so judges can try the demo.
/// TODO(22 Dec workshop): ask Zama for canonical BSC testnet cUSDT /
/// wrapper addresses and OZ-vs-0.14 compatibility; swap this out then.
contract AjoTestToken is ZamaBscConfig {
    string public constant name = "AjoShield Test cUSDT";
    string public constant symbol = "tcUSDT";
    uint8 public constant decimals = 6;

    mapping(address => euint64) private _balances;
    mapping(address => mapping(address => uint256)) private _operatorUntil;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 amount);
    event OperatorSet(address indexed holder, address indexed operator, uint256 until);
    event FaucetMint(address indexed to, uint64 amount);

    error InvalidReceiver();
    error NotOperator();

    /// @notice Open faucet for judges. Plaintext amount in, encrypted
    /// balance out. Testnet/demo only, never a real asset.
    function faucetMint(address to, uint64 amount) external {
        if (to == address(0)) revert InvalidReceiver();
        euint64 minted = FHE.asEuint64(amount);
        _balances[to] = FHE.isInitialized(_balances[to]) ? FHE.add(_balances[to], minted) : minted;
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        emit FaucetMint(to, amount);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function setOperator(address operator, uint256 until) external {
        _operatorUntil[msg.sender][operator] = until;
        emit OperatorSet(msg.sender, operator, until);
    }

    function isOperator(address holder, address operator) public view returns (bool) {
        return holder == operator || _operatorUntil[holder][operator] > block.timestamp;
    }

    function confidentialTransfer(address to, externalEuint64 encryptedAmount, bytes calldata inputProof)
        external
        returns (euint64 transferred)
    {
        return _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred) {
        return _transfer(msg.sender, to, amount);
    }

    function confidentialTransferFrom(
        address from,
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred) {
        if (!isOperator(from, msg.sender)) revert NotOperator();
        return _transfer(from, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    function confidentialTransferAndCall(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes calldata data
    ) external returns (euint64 transferred) {
        transferred = _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
        if (to.code.length > 0) {
            FHE.allowTransient(transferred, to);
            ebool ok = IERC7984Receiver(to).onConfidentialTransferReceived(msg.sender, msg.sender, transferred, data);
            // Mirror OZ ERC7984Upgradeable: token evaluates receiver's ebool for refund
            euint64 refund = _transfer(to, msg.sender, FHE.select(ok, FHE.asEuint64(0), transferred));
            transferred = FHE.sub(transferred, refund);
            FHE.allowTransient(transferred, msg.sender);
        }
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        if (to == address(0)) revert InvalidReceiver();
        euint64 fromBal = FHE.isInitialized(_balances[from]) ? _balances[from] : FHE.asEuint64(0);
        // Silent-zero: insufficient balance moves 0, balance state never leaks.
        transferred = FHE.select(FHE.le(amount, fromBal), amount, FHE.asEuint64(0));
        _balances[from] = FHE.sub(fromBal, transferred);
        FHE.allowThis(_balances[from]);
        FHE.allow(_balances[from], from);
        _balances[to] = FHE.isInitialized(_balances[to])
            ? FHE.add(_balances[to], transferred)
            : transferred;
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
        FHE.allowThis(transferred);
        FHE.allowTransient(transferred, msg.sender);
        emit ConfidentialTransfer(from, to, transferred);
    }
}
