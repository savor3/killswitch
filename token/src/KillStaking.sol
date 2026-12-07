// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title KillStaking
/// @notice Holders lock a token (e.g. $KILL) and earn rewards from a pool the owner funds, shared in proportion to
///         what each has staked, over time. Leaving takes two steps: request (the amount stops earning at once) and,
///         after the unstake delay, withdraw.
/// @dev    Placeholder rules until the team decides (all settings, no code change): rewards from an owner-funded pool,
///         paid in `rewardToken`; unstake delay 7 days. Classic reward-per-token accounting. Staking carries no
///         slashing risk: slashing applies to guardian bonds (GuardianRegistry), not to stakers.
contract KillStaking is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    IERC20 public immutable stakingToken;
    IERC20 public immutable rewardToken;

    uint256 public totalStaked;
    mapping(address => uint256) public stakedOf;

    // rewards: `rewardRate` per second until `periodFinish`, shared by everything staked
    uint256 public rewardRate;
    uint256 public periodFinish;
    uint256 public lastUpdate;
    uint256 public rewardPerTokenStored;
    mapping(address => uint256) public paidPerToken;
    mapping(address => uint256) public earnedStored;
    /// @notice Rewards handed out to stakers so far, and paid to them: the difference is owed, and never re-promised.
    uint256 public accrued;
    uint256 public paid;

    // leaving
    uint256 public unstakeDelay = 7 days;
    uint256 public constant MAX_UNSTAKE_DELAY = 60 days;
    struct Pending {
        uint128 amount;
        uint64 readyAt;
    }
    mapping(address => Pending) public pending;
    /// @notice Tokens waiting out the unstake delay: holders' money, never counted as reward.
    uint256 public pendingTotal;

    event Staked(address indexed who, uint256 amount);
    event UnstakeRequested(address indexed who, uint256 amount, uint256 readyAt);
    event Withdrawn(address indexed who, uint256 amount);
    event RewardPaid(address indexed who, uint256 amount);
    event RewardsAdded(uint256 amount, uint256 duration, uint256 rate);
    event UnstakeDelaySet(uint256 delay);

    error ZeroAmount();
    error NotEnoughStaked(uint256 have, uint256 want);
    error NotReady(uint256 readyAt);
    error NothingPending();
    error BadDuration();
    error RewardTooHigh();
    error DelayTooLong();

    constructor(IERC20 stakingToken_, IERC20 rewardToken_, address owner_) Ownable(owner_) {
        stakingToken = stakingToken_;
        rewardToken = rewardToken_;
    }

    // ------------------------------------------------------------------ views
    function lastTimeRewardApplies() public view returns (uint256) {
        return block.timestamp < periodFinish ? block.timestamp : periodFinish;
    }

    function rewardPerToken() public view returns (uint256) {
        if (totalStaked == 0) return rewardPerTokenStored;
        return rewardPerTokenStored + ((lastTimeRewardApplies() - lastUpdate) * rewardRate * 1e18) / totalStaked;
    }

    function earned(address who) public view returns (uint256) {
        return earnedStored[who] + (stakedOf[who] * (rewardPerToken() - paidPerToken[who])) / 1e18;
    }

    modifier settle(address who) {
        if (totalStaked > 0) accrued += (lastTimeRewardApplies() - lastUpdate) * rewardRate;
        rewardPerTokenStored = rewardPerToken();
        lastUpdate = lastTimeRewardApplies();
        if (who != address(0)) {
            earnedStored[who] = earned(who);
            paidPerToken[who] = rewardPerTokenStored;
        }
        _;
    }

    // ------------------------------------------------------------------ holders
    function stake(uint256 amount) external nonReentrant settle(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        stakingToken.safeTransferFrom(msg.sender, address(this), amount);
        totalStaked += amount;
        stakedOf[msg.sender] += amount;
        emit Staked(msg.sender, amount);
    }

    /// @notice Start leaving with `amount`: it stops earning now and can be withdrawn after the unstake delay. A new
    ///         request adds to what is already pending and restarts the delay.
    function requestUnstake(uint256 amount) external nonReentrant settle(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        uint256 have = stakedOf[msg.sender];
        if (amount > have) revert NotEnoughStaked(have, amount);
        stakedOf[msg.sender] = have - amount;
        totalStaked -= amount;
        Pending storage p = pending[msg.sender];
        p.amount += uint128(amount);
        p.readyAt = uint64(block.timestamp + unstakeDelay);
        pendingTotal += amount;
        emit UnstakeRequested(msg.sender, amount, p.readyAt);
    }

    function withdraw() external nonReentrant {
        Pending memory p = pending[msg.sender];
        if (p.amount == 0) revert NothingPending();
        if (block.timestamp < p.readyAt) revert NotReady(p.readyAt);
        delete pending[msg.sender];
        pendingTotal -= p.amount;
        stakingToken.safeTransfer(msg.sender, p.amount);
        emit Withdrawn(msg.sender, p.amount);
    }

    function claim() external nonReentrant settle(msg.sender) {
        uint256 r = earnedStored[msg.sender];
        if (r == 0) return;
        earnedStored[msg.sender] = 0;
        paid += r;
        rewardToken.safeTransfer(msg.sender, r);
        emit RewardPaid(msg.sender, r);
    }

    // ------------------------------------------------------------------ owner (a multisig on mainnet)
    /// @notice Add `amount` of reward to be paid out over `duration` seconds (any unpaid remainder is rolled in).
    function addRewards(uint256 amount, uint256 duration) external onlyOwner nonReentrant settle(address(0)) {
        if (duration == 0) revert BadDuration();
        rewardToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 leftover = block.timestamp < periodFinish ? (periodFinish - block.timestamp) * rewardRate : 0;
        rewardRate = (amount + leftover) / duration;
        // never promise more than the contract holds for rewards: not holders' own tokens (when rewards are paid in
        // the staked token), and not rewards already earned and still to be claimed
        uint256 held = rewardToken.balanceOf(address(this));
        if (address(rewardToken) == address(stakingToken)) held -= totalStaked + pendingTotal;
        held -= accrued - paid;
        if (rewardRate * duration > held) revert RewardTooHigh();
        lastUpdate = block.timestamp;
        periodFinish = block.timestamp + duration;
        emit RewardsAdded(amount, duration, rewardRate);
    }

    function setUnstakeDelay(uint256 delay) external onlyOwner {
        if (delay > MAX_UNSTAKE_DELAY) revert DelayTooLong();
        unstakeDelay = delay;
        emit UnstakeDelaySet(delay);
    }

}
