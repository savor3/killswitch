// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title GuardianRegistry
/// @notice Guardians lock a bond (a safety deposit) to be listed as active. Wallet owners pick their guardian from the
///         active list. A guardian that misbehaves can lose part of its bond, but only through the slasher contract,
///         which the owner can swap for another way of deciding (a vote, an arbiter) without touching bonds.
///         Leaving takes two steps: request exit (no longer active at once) and, after the withdraw delay, withdraw;
///         a guardian under an open slashing case can't complete its exit.
/// @dev    Placeholder rules until the team decides (all settings): bond 100,000 tokens, approved guardians only,
///         withdraw delay 14 days. The bond token is a constructor setting ($KILL, or USDC).
contract GuardianRegistry is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable bondToken;
    uint256 public bondAmount;
    bool public openToAll; // false: only approved guardians may bond
    uint256 public withdrawDelay = 14 days;
    uint256 public constant MAX_WITHDRAW_DELAY = 90 days;
    address public slasher;

    struct Guardian {
        uint256 bond;
        uint64 exitReadyAt; // 0: not leaving
        bool approved;
        uint32 openCases; // slashing cases in progress
    }
    mapping(address => Guardian) public guardians;

    event Approved(address indexed guardian, bool approved);
    event Bonded(address indexed guardian, uint256 amount, uint256 total);
    event ExitRequested(address indexed guardian, uint256 readyAt);
    event Withdrawn(address indexed guardian, uint256 amount);
    event Slashed(address indexed guardian, uint256 amount, address indexed to);
    event CaseOpened(address indexed guardian);
    event CaseClosed(address indexed guardian);
    event SettingsChanged(uint256 bondAmount, bool openToAll, uint256 withdrawDelay);
    event SlasherSet(address slasher);

    error NotApproved();
    error Leaving();
    error NotLeaving();
    error NotReady(uint256 readyAt);
    error UnderCase();
    error OnlySlasher();
    error ZeroAmount();
    error DelayTooLong();

    constructor(IERC20 bondToken_, uint256 bondAmount_, address owner_) Ownable(owner_) {
        bondToken = bondToken_;
        bondAmount = bondAmount_;
    }

    modifier onlySlasher() {
        if (msg.sender != slasher) revert OnlySlasher();
        _;
    }

    // ------------------------------------------------------------------ views
    /// @notice Listed and trustworthy now: bonded at least the bond amount, allowed, and not leaving.
    function isActive(address g) public view returns (bool) {
        Guardian storage x = guardians[g];
        return x.bond >= bondAmount && (openToAll || x.approved) && x.exitReadyAt == 0;
    }

    function bondOf(address g) external view returns (uint256) {
        return guardians[g].bond;
    }

    // ------------------------------------------------------------------ guardians
    /// @notice Lock (more) bond. Anyone may top up a guardian's bond; the guardian alone can take it out.
    function bond(address g, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Guardian storage x = guardians[g];
        if (!openToAll && !x.approved) revert NotApproved();
        if (x.exitReadyAt != 0) revert Leaving();
        bondToken.safeTransferFrom(msg.sender, address(this), amount);
        x.bond += amount;
        emit Bonded(g, amount, x.bond);
    }

    function requestExit() external {
        Guardian storage x = guardians[msg.sender];
        if (x.bond == 0) revert ZeroAmount();
        if (x.exitReadyAt != 0) revert Leaving();
        x.exitReadyAt = uint64(block.timestamp + withdrawDelay);
        emit ExitRequested(msg.sender, x.exitReadyAt);
    }

    function withdraw() external nonReentrant {
        Guardian storage x = guardians[msg.sender];
        if (x.exitReadyAt == 0) revert NotLeaving();
        if (block.timestamp < x.exitReadyAt) revert NotReady(x.exitReadyAt);
        if (x.openCases > 0) revert UnderCase();
        uint256 amount = x.bond;
        x.bond = 0;
        x.exitReadyAt = 0;
        bondToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    // ------------------------------------------------------------------ slasher (the swappable deciding contract)
    function openCase(address g) external onlySlasher {
        guardians[g].openCases += 1;
        emit CaseOpened(g);
    }

    function closeCase(address g) external onlySlasher {
        if (guardians[g].openCases > 0) guardians[g].openCases -= 1;
        emit CaseClosed(g);
    }

    /// @notice Take up to `amount` of a guardian's bond and send it to `to` (e.g. the wallet owner it failed). Returns
    ///         what was actually taken (capped at the bond).
    function slash(address g, uint256 amount, address to) external onlySlasher nonReentrant returns (uint256 taken) {
        Guardian storage x = guardians[g];
        taken = amount > x.bond ? x.bond : amount;
        x.bond -= taken;
        if (taken > 0) bondToken.safeTransfer(to, taken);
        emit Slashed(g, taken, to);
    }

    // ------------------------------------------------------------------ owner (a multisig on mainnet)
    function setApproved(address g, bool ok) external onlyOwner {
        guardians[g].approved = ok;
        emit Approved(g, ok);
    }

    function setSettings(uint256 bondAmount_, bool openToAll_, uint256 withdrawDelay_) external onlyOwner {
        if (withdrawDelay_ > MAX_WITHDRAW_DELAY) revert DelayTooLong();
        bondAmount = bondAmount_;
        openToAll = openToAll_;
        withdrawDelay = withdrawDelay_;
        emit SettingsChanged(bondAmount_, openToAll_, withdrawDelay_);
    }

    /// @notice Who decides slashing: swap in another contract (a vote, an arbiter) without touching bonds.
    function setSlasher(address slasher_) external onlyOwner {
        slasher = slasher_;
        emit SlasherSet(slasher_);
    }
}
