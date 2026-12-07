// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {KillStaking} from "../src/KillStaking.sol";
import {GuardianRegistry} from "../src/GuardianRegistry.sol";
import {MultisigSlasher} from "../src/MultisigSlasher.sol";

contract TestKill is ERC20 {
    constructor() ERC20("Killswitch", "KILL") {
        _mint(msg.sender, 1_000_000_000 ether);
    }
}

/// Staking (lock $KILL, earn from a funded pool, leave after a delay), guardian bonds (lock a bond to be active, leave
/// after a delay) and slashing (a case, a challenge window, then part of the bond to the victim and the treasury).
contract StakingAndBondsTest is Test {
    TestKill kill;
    KillStaking staking;
    GuardianRegistry registry;
    MultisigSlasher slasher;

    address team = makeAddr("teamMultisig");
    address treasury = makeAddr("treasury");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address guardian = makeAddr("guardian");
    address victim = makeAddr("victim");
    uint256 constant BOND = 100_000 ether;

    function setUp() public {
        kill = new TestKill();
        staking = new KillStaking(kill, kill, team);
        registry = new GuardianRegistry(kill, BOND, team);
        slasher = new MultisigSlasher(registry, treasury, team);
        vm.prank(team);
        registry.setSlasher(address(slasher));
        for (uint256 i; i < 4; ++i) kill.transfer([alice, bob, guardian, team][i], 1_000_000 ether);
        vm.prank(alice);
        kill.approve(address(staking), type(uint256).max);
        vm.prank(bob);
        kill.approve(address(staking), type(uint256).max);
        vm.prank(team);
        kill.approve(address(staking), type(uint256).max);
        vm.prank(guardian);
        kill.approve(address(registry), type(uint256).max);
    }

    // ================================================================ staking
    function test_rewardsSharedByStake() public {
        vm.prank(alice);
        staking.stake(100 ether);
        vm.prank(bob);
        staking.stake(300 ether);
        vm.prank(team);
        staking.addRewards(4_000 ether, 4 days);
        vm.warp(block.timestamp + 4 days);
        assertApproxEqRel(staking.earned(alice), 1_000 ether, 1e12, "alice has 1/4 of the stake");
        assertApproxEqRel(staking.earned(bob), 3_000 ether, 1e12, "bob has 3/4");
        uint256 before = kill.balanceOf(alice);
        vm.prank(alice);
        staking.claim();
        assertApproxEqRel(kill.balanceOf(alice) - before, 1_000 ether, 1e12);
    }

    function test_unstakeWaitsAndStopsEarning() public {
        vm.prank(alice);
        staking.stake(100 ether);
        vm.prank(team);
        staking.addRewards(1_000 ether, 10 days);
        vm.warp(block.timestamp + 1 days);
        vm.prank(alice);
        staking.requestUnstake(100 ether);
        uint256 earnedThen = staking.earned(alice);
        vm.warp(block.timestamp + 3 days);
        assertEq(staking.earned(alice), earnedThen, "nothing earned while leaving");
        vm.prank(alice);
        vm.expectRevert();
        staking.withdraw(); // the 7-day delay isn't over
        vm.warp(block.timestamp + 4 days);
        uint256 before = kill.balanceOf(alice);
        vm.prank(alice);
        staking.withdraw();
        assertEq(kill.balanceOf(alice) - before, 100 ether);
    }

    function test_stakersAlwaysGetTheirStakeBack() public {
        // stakes and rewards sit in the same contract: paying every reward never touches stakers' own tokens
        vm.prank(alice);
        staking.stake(1_000 ether);
        vm.prank(bob);
        staking.stake(500 ether);
        vm.prank(team);
        staking.addRewards(900 ether, 1 days);
        vm.warp(block.timestamp + 2 days);
        for (uint256 i; i < 2; ++i) {
            address who = [alice, bob][i];
            uint256 before = kill.balanceOf(who);
            vm.startPrank(who);
            staking.claim();
            staking.requestUnstake(staking.stakedOf(who));
            vm.stopPrank();
            vm.warp(block.timestamp + 7 days);
            vm.prank(who);
            staking.withdraw();
            assertGt(kill.balanceOf(who) - before, who == alice ? 1_000 ether : 500 ether, "stake back, plus rewards");
        }
        assertLe(kill.balanceOf(address(staking)), 1 ether, "only rounding dust left");
    }

    function test_cantPromiseMoreThanFunded() public {
        vm.prank(alice);
        staking.stake(1_000 ether);
        vm.prank(team);
        staking.addRewards(100 ether, 10 days);
        // owed rewards and stakers' tokens are off limits: topping up 0 can't stretch into a new period's promise
        vm.warp(block.timestamp + 5 days);
        vm.prank(team);
        staking.addRewards(0, 1 days); // re-spreads the 50 not yet paid out over 1 day: allowed
        vm.warp(block.timestamp + 1 days);
        assertApproxEqRel(staking.earned(alice), 100 ether, 1e12, "all of it, no more");
    }

    function test_onlyOwnerFundsAndSets() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        staking.setUnstakeDelay(0);
    }

    function testFuzz_neverPaysMoreThanFunded(uint96 a, uint96 b, uint32 t1, uint32 t2) public {
        uint256 sa = bound(a, 1 ether, 100_000 ether);
        uint256 sb = bound(b, 1 ether, 100_000 ether);
        vm.prank(alice);
        staking.stake(sa);
        vm.prank(team);
        staking.addRewards(10_000 ether, 30 days);
        vm.warp(block.timestamp + bound(t1, 0, 40 days));
        vm.prank(bob);
        staking.stake(sb);
        vm.warp(block.timestamp + bound(t2, 0, 40 days));
        assertLe(staking.earned(alice) + staking.earned(bob), 10_000 ether);
        vm.prank(alice);
        staking.claim();
        vm.prank(bob);
        staking.claim();
        assertGe(kill.balanceOf(address(staking)), sa + sb, "stakers' own tokens are always still there");
    }

    // ================================================================ guardian bonds
    function test_bondMakesActiveOnlyWhenApprovedAndFull() public {
        vm.prank(guardian);
        vm.expectRevert(GuardianRegistry.NotApproved.selector);
        registry.bond(guardian, BOND);
        vm.prank(team);
        registry.setApproved(guardian, true);
        vm.prank(guardian);
        registry.bond(guardian, BOND / 2);
        assertFalse(registry.isActive(guardian), "half a bond isn't enough");
        vm.prank(guardian);
        registry.bond(guardian, BOND / 2);
        assertTrue(registry.isActive(guardian));
    }

    function test_openToAllIsJustASetting() public {
        vm.prank(team);
        registry.setSettings(BOND, true, 14 days);
        vm.prank(guardian);
        registry.bond(guardian, BOND);
        assertTrue(registry.isActive(guardian));
    }

    function test_exitWaitsAndDeactivates() public {
        _activeGuardian();
        vm.prank(guardian);
        registry.requestExit();
        assertFalse(registry.isActive(guardian), "inactive as soon as it asks to leave");
        vm.prank(guardian);
        vm.expectRevert();
        registry.withdraw();
        vm.warp(block.timestamp + 14 days);
        vm.prank(guardian);
        registry.withdraw();
        assertEq(kill.balanceOf(guardian), 1_000_000 ether);
    }

    function test_onlySlasherCanSlash() public {
        _activeGuardian();
        vm.prank(team);
        vm.expectRevert(GuardianRegistry.OnlySlasher.selector);
        registry.slash(guardian, 1 ether, team);
    }

    // ================================================================ slashing
    function test_caseWindowThenVictimRepaidFirst() public {
        _activeGuardian();
        vm.prank(team);
        uint256 id = slasher.propose(guardian, 5_000, victim, 20_000 ether, "ipfs://evidence");
        vm.expectRevert();
        slasher.execute(id); // the 3-day window isn't over
        vm.prank(guardian);
        slasher.answer(id, "ipfs://my-side");
        vm.warp(block.timestamp + 3 days);
        slasher.execute(id); // anyone, after the window
        assertEq(kill.balanceOf(victim), 20_000 ether, "the victim gets their loss back first");
        assertEq(kill.balanceOf(treasury), 30_000 ether, "the rest of the 50% to the treasury");
        assertEq(registry.bondOf(guardian), 50_000 ether);
        assertFalse(registry.isActive(guardian), "below the bond: no longer active");
    }

    function test_droppedCaseTakesNothing() public {
        _activeGuardian();
        vm.prank(team);
        uint256 id = slasher.propose(guardian, 5_000, victim, 1 ether, "ipfs://evidence");
        vm.prank(team);
        slasher.drop(id, "the guardian showed it was tricked by a valid-looking request");
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(MultisigSlasher.NotOpen.selector);
        slasher.execute(id);
        assertEq(registry.bondOf(guardian), BOND);
    }

    function test_cantRunFromAnOpenCase() public {
        _activeGuardian();
        vm.prank(guardian);
        registry.requestExit();
        vm.prank(team);
        uint256 id = slasher.propose(guardian, 5_000, victim, 1 ether, "ipfs://evidence");
        vm.warp(block.timestamp + 14 days);
        vm.prank(guardian);
        vm.expectRevert(GuardianRegistry.UnderCase.selector);
        registry.withdraw();
        slasher.execute(id);
        vm.prank(guardian);
        registry.withdraw(); // what is left, once the case is closed
        assertEq(kill.balanceOf(guardian), 1_000_000 ether - BOND / 2);
    }

    function test_capAndOnlyTeamProposes() public {
        _activeGuardian();
        vm.prank(team);
        vm.expectRevert(MultisigSlasher.TooMuch.selector);
        slasher.propose(guardian, 6_000, victim, 1, "x"); // over the 50% cap
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        slasher.propose(guardian, 1_000, victim, 1, "x");
    }

    function test_slasherIsSwappable() public {
        _activeGuardian();
        MultisigSlasher other = new MultisigSlasher(registry, treasury, alice);
        vm.prank(team);
        registry.setSlasher(address(other));
        vm.prank(team);
        vm.expectRevert(GuardianRegistry.OnlySlasher.selector);
        slasher.propose(guardian, 1_000, victim, 1, "the old slasher no longer decides");
        vm.prank(alice);
        other.propose(guardian, 1_000, victim, 1, "the new one does");
    }

    function _activeGuardian() internal {
        vm.prank(team);
        registry.setApproved(guardian, true);
        vm.prank(guardian);
        registry.bond(guardian, BOND);
    }
}
