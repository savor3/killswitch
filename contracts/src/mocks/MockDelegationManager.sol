// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MMDelegation} from "../KillswitchAccount.sol";

/// @notice A MetaMask account in tests: it runs a call only when MetaMask's DelegationManager asks (executeFromExecutor).
contract MockMetaMaskAccount {
    address public immutable manager;

    constructor(address manager_) {
        manager = manager_;
    }

    function executeFromExecutor(bytes32, bytes calldata execution) external returns (bytes[] memory out) {
        require(msg.sender == manager, "only the DelegationManager");
        address target = address(bytes20(execution[0:20]));
        uint256 value = uint256(bytes32(execution[20:52]));
        (bool ok, bytes memory ret) = target.call{value: value}(execution[52:]);
        require(ok, "execution failed");
        out = new bytes[](1);
        out[0] = ret;
    }

    // the account's owner, in tests: anything (e.g. approve a token, enable a delegation)
    function call(address target, bytes calldata data) external {
        (bool ok,) = target.call(data);
        require(ok, "call failed");
    }
}

/// @notice A stand-in for MetaMask's DelegationManager in tests (placed at its canonical address with vm.etch): the same
///         redeemDelegations interface and permission-context format (abi.encode(Delegation[]), leaf first), the same
///         rules that matter here (the first link's delegate must be the caller; the root delegator, which must have
///         enabled the delegation, runs the call), and an ERC-20 per-period limit from the first caveat's terms
///         (token 20 bytes, periodAmount, periodDuration, startDate: as MetaMask's ERC20PeriodTransferEnforcer).
contract MockDelegationManager {
    mapping(bytes32 => bool) public enabled;
    mapping(bytes32 => mapping(uint256 => uint256)) public spentInPeriod;

    error InvalidDelegate();
    error NotEnabled();
    error PeriodLimit(uint256 wanted, uint256 left);

    function hashOf(MMDelegation memory d) public pure returns (bytes32) {
        return keccak256(abi.encode(d.delegate, d.delegator, d.authority, d.salt, keccak256(abi.encode(d.caveats))));
    }

    /// The delegator turns a delegation on (stands in for its signature).
    function enable(MMDelegation calldata d) external {
        require(msg.sender == d.delegator, "only the delegator");
        enabled[hashOf(d)] = true;
    }

    function disable(MMDelegation calldata d) external {
        require(msg.sender == d.delegator, "only the delegator");
        enabled[hashOf(d)] = false;
    }

    function redeemDelegations(bytes[] calldata contexts, bytes32[] calldata modes, bytes[] calldata executions) external {
        for (uint256 i; i < contexts.length; ++i) {
            MMDelegation[] memory chain = abi.decode(contexts[i], (MMDelegation[]));
            if (chain.length == 0 || chain[0].delegate != msg.sender) revert InvalidDelegate();
            MMDelegation memory root = chain[chain.length - 1];
            bytes32 h = hashOf(root);
            if (!enabled[h]) revert NotEnabled();
            if (root.caveats.length > 0) {
                bytes memory t = root.caveats[0].terms;
                (uint256 amount_, uint256 duration_, uint256 start_) = _terms(t);
                uint256 period = (block.timestamp - start_) / duration_;
                // execution: token(20) | value(32) | transfer(to, amount)
                bytes calldata ex = executions[i];
                uint256 amt = abi.decode(ex[52 + 4 + 32:52 + 4 + 64], (uint256));
                uint256 left = amount_ - spentInPeriod[h][period];
                if (amt > left) revert PeriodLimit(amt, left);
                spentInPeriod[h][period] += amt;
            }
            MockMetaMaskAccount(root.delegator).executeFromExecutor(modes[i], executions[i]);
        }
    }

    function _terms(bytes memory t) internal pure returns (uint256 amount_, uint256 duration_, uint256 start_) {
        require(t.length == 116, "terms");
        assembly {
            amount_ := mload(add(t, 52))
            duration_ := mload(add(t, 84))
            start_ := mload(add(t, 116))
        }
    }
}
