// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/token/ERC20/IERC20.sol";
import {ISpendPermissionManager} from "../KillswitchAccount.sol";

/// @notice A stand-in for Coinbase's SpendPermissionManager in tests (placed at its canonical address with vm.etch):
///         the same permission struct and the same rules that matter here. Only the account approves its own
///         permission; only the named spender spends; at most `allowance` per `period`, between `start` and `end`;
///         the tokens go to the spender. The real one moves them through the Coinbase smart wallet; this one uses
///         an ERC-20 allowance the test's "Base Account" gives it.
contract MockSpendPermissionManager {
    struct Period {
        uint48 start;
        uint160 spent;
    }

    mapping(bytes32 => bool) public approved;
    mapping(bytes32 => bool) public revoked;
    mapping(bytes32 => Period) public periods;

    error InvalidSender(address sender, address expected);
    error UnauthorizedSpendPermission();
    error ExceededSpendPermission(uint256 value, uint256 allowance);
    error ZeroValue();

    function getHash(ISpendPermissionManager.SpendPermission calldata p) public pure returns (bytes32) {
        return keccak256(abi.encode(p.account, p.spender, p.token, p.allowance, p.period, p.start, p.end, p.salt, keccak256(p.extraData)));
    }

    function approve(ISpendPermissionManager.SpendPermission calldata p) external returns (bool) {
        if (msg.sender != p.account) revert InvalidSender(msg.sender, p.account);
        approved[getHash(p)] = true;
        return true;
    }

    function revoke(ISpendPermissionManager.SpendPermission calldata p) external {
        if (msg.sender != p.account) revert InvalidSender(msg.sender, p.account);
        revoked[getHash(p)] = true;
    }

    function spend(ISpendPermissionManager.SpendPermission calldata p, uint160 value) external {
        if (msg.sender != p.spender) revert InvalidSender(msg.sender, p.spender);
        if (value == 0) revert ZeroValue();
        bytes32 h = getHash(p);
        if (!approved[h] || revoked[h] || block.timestamp < p.start || block.timestamp >= p.end) revert UnauthorizedSpendPermission();
        Period storage cur = periods[h];
        uint48 start = p.start + uint48((block.timestamp - p.start) / p.period) * p.period;
        if (cur.start != start) {
            cur.start = start;
            cur.spent = 0;
        }
        uint256 total = uint256(cur.spent) + value;
        if (total > p.allowance) revert ExceededSpendPermission(total, p.allowance);
        cur.spent = uint160(total);
        IERC20(p.token).transferFrom(p.account, p.spender, value);
    }
}
