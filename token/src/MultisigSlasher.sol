// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {GuardianRegistry} from "./GuardianRegistry.sol";

/// @title MultisigSlasher
/// @notice One way of deciding slashing: the owner (the team multisig) proposes a case against a guardian, with the
///         evidence; the guardian gets a challenge window to answer publicly; the owner can drop the case at any time;
///         once the window has passed, anyone can carry it out. The slashed part of the bond goes first to the person
///         the guardian failed (up to the loss stated in the case), the rest to the treasury.
/// @dev    Swappable: the registry's owner points `slasher` at another contract to decide differently (a token vote,
///         an outside arbiter). Placeholder rules until the team decides (settings): 3-day window, up to 50% a case.
contract MultisigSlasher is Ownable {
    GuardianRegistry public immutable registry;
    address public treasury;
    uint256 public challengeWindow = 3 days;
    uint256 public maxBps = 5_000; // at most 50% of the bond per case
    uint256 public constant MIN_WINDOW = 1 hours;

    enum Status {
        None,
        Open,
        Dropped,
        Executed
    }

    struct Case {
        address guardian;
        uint16 bps; // share of the bond to take
        uint64 executableAt;
        Status status;
        address victim; // repaid first
        uint256 loss; // what the victim lost, in the bond token: the most they get
        string evidence; // a link or hash: what the guardian did
    }
    Case[] public cases;

    event CaseProposed(uint256 indexed id, address indexed guardian, uint256 bps, address victim, uint256 loss, string evidence, uint256 executableAt);
    event GuardianAnswered(uint256 indexed id, string answer);
    event CaseDropped(uint256 indexed id, string why);
    event CaseExecuted(uint256 indexed id, uint256 taken, uint256 toVictim, uint256 toTreasury);
    event SettingsChanged(uint256 challengeWindow, uint256 maxBps, address treasury);

    error TooMuch();
    error NotOpen();
    error TooEarly(uint256 executableAt);
    error NotTheGuardian();
    error WindowTooShort();

    constructor(GuardianRegistry registry_, address treasury_, address owner_) Ownable(owner_) {
        registry = registry_;
        treasury = treasury_;
    }

    function casesCount() external view returns (uint256) {
        return cases.length;
    }

    /// @notice Open a case: the guardian can't leave with its bond while it is open.
    function propose(address guardian, uint16 bps, address victim, uint256 loss, string calldata evidence) external onlyOwner returns (uint256 id) {
        if (bps == 0 || bps > maxBps) revert TooMuch();
        id = cases.length;
        uint64 at = uint64(block.timestamp + challengeWindow);
        cases.push(Case({guardian: guardian, bps: bps, executableAt: at, status: Status.Open, victim: victim, loss: loss, evidence: evidence}));
        registry.openCase(guardian);
        emit CaseProposed(id, guardian, bps, victim, loss, evidence, at);
    }

    /// @notice The guardian's public answer (a link to its side of the story), during the window or after.
    function answer(uint256 id, string calldata text) external {
        Case storage c = cases[id];
        if (msg.sender != c.guardian) revert NotTheGuardian();
        if (c.status != Status.Open) revert NotOpen();
        emit GuardianAnswered(id, text);
    }

    function drop(uint256 id, string calldata why) external onlyOwner {
        Case storage c = cases[id];
        if (c.status != Status.Open) revert NotOpen();
        c.status = Status.Dropped;
        registry.closeCase(c.guardian);
        emit CaseDropped(id, why);
    }

    /// @notice After the challenge window, anyone carries out an open case.
    function execute(uint256 id) external {
        Case storage c = cases[id];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp < c.executableAt) revert TooEarly(c.executableAt);
        c.status = Status.Executed;
        uint256 amount = (registry.bondOf(c.guardian) * c.bps) / 10_000;
        uint256 toVictim = amount < c.loss ? amount : c.loss;
        uint256 a = toVictim > 0 ? registry.slash(c.guardian, toVictim, c.victim) : 0;
        uint256 b = amount > toVictim ? registry.slash(c.guardian, amount - toVictim, treasury) : 0;
        registry.closeCase(c.guardian);
        emit CaseExecuted(id, a + b, a, b);
    }

    function setSettings(uint256 window, uint256 maxBps_, address treasury_) external onlyOwner {
        if (window < MIN_WINDOW) revert WindowTooShort();
        if (maxBps_ > 10_000) revert TooMuch();
        challengeWindow = window;
        maxBps = maxBps_;
        treasury = treasury_;
        emit SettingsChanged(window, maxBps_, treasury_);
    }
}
