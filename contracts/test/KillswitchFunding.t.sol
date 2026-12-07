// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {KillswitchAccount, ISpendPermissionManager} from "../src/KillswitchAccount.sol";
import {KillswitchFactory} from "../src/KillswitchFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockSpendPermissionManager} from "../src/mocks/MockSpendPermissionManager.sol";

/// Funding a Killswitch wallet from the owner's Base Account (Coinbase spend permissions): the money stays in the
/// Base Account until a payment needs it, and the agents' caps count exactly what leaves the Killswitch wallet.
contract KillswitchFundingTest is Test {
    KillswitchAccount acct;
    MockERC20 usdc;
    MockSpendPermissionManager spm;

    address owner = makeAddr("owner");
    address baseAccount = makeAddr("baseAccount"); // the owner's Coinbase Base Account
    uint256 guardianPk = 0xA11CE;
    address guardian;
    uint256 agentPk = 0xB0B;
    address vendor = makeAddr("vendor");
    address stranger = makeAddr("stranger");
    bytes32 constant PAYER = keccak256("payer");

    ISpendPermissionManager.SpendPermission perm;

    function setUp() public {
        guardian = vm.addr(guardianPk);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        // Coinbase's manager, where the wallet expects it
        vm.etch(0xf85210B21cC50302F477BA56686d2019dC9b67Ad, address(new MockSpendPermissionManager()).code);
        spm = MockSpendPermissionManager(0xf85210B21cC50302F477BA56686d2019dC9b67Ad);

        KillswitchFactory factory = new KillswitchFactory();
        vm.prank(owner);
        acct = KillswitchAccount(payable(factory.createAccount(guardian, bytes32(0))));

        // the agent: USDC transfers, 50 a day, co-sign above 20
        KillswitchAccount.CallRule[] memory r = new KillswitchAccount.CallRule[](1);
        r[0] = KillswitchAccount.CallRule(address(usdc), usdc.transfer.selector);
        KillswitchAccount.SpendLimit[] memory l = new KillswitchAccount.SpendLimit[](1);
        l[0] = KillswitchAccount.SpendLimit(address(usdc), 50e6, 20e6, 1 days);
        vm.prank(owner);
        acct.grant(PAYER, "payer", vm.addr(agentPk), uint48(block.timestamp + 7 days), r, l);

        // the Base Account holds the money and lets the Killswitch wallet take up to 30 USDC a day
        usdc.mint(baseAccount, 1000e6);
        vm.prank(baseAccount);
        usdc.approve(address(spm), type(uint256).max);
        perm = ISpendPermissionManager.SpendPermission({
            account: baseAccount, spender: address(acct), token: address(usdc), allowance: 30e6, period: 1 days,
            start: uint48(block.timestamp), end: uint48(block.timestamp + 30 days), salt: 1, extraData: ""
        });
        vm.prank(baseAccount);
        spm.approve(perm);
        vm.prank(owner);
        acct.setFundingSource(address(usdc), baseAccount);
    }

    // ---------------------------------------------------------------- helpers
    function _pay(address to, uint256 amt) internal view returns (KillswitchAccount.Call[] memory c) {
        c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(usdc), 0, abi.encodeCall(usdc.transfer, (to, amt)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function execExternal(bytes32 id, KillswitchAccount.Call[] memory calls) external {
        (KillswitchAccount.Agent memory a,) = acct.getAgent(id);
        uint256 deadline = block.timestamp + 1 hours;
        acct.executeAsAgent(id, calls, deadline, _sign(agentPk, acct.opDigest(id, calls, a.nonce, deadline)), "");
    }

    function _one(ISpendPermissionManager.SpendPermission memory p, uint160 v)
        internal
        pure
        returns (ISpendPermissionManager.SpendPermission[] memory ps, uint160[] memory vs)
    {
        ps = new ISpendPermissionManager.SpendPermission[](1);
        ps[0] = p;
        vs = new uint160[](1);
        vs[0] = v;
    }

    // ---------------------------------------------------------------- funding
    function test_guardianFundsThenAgentPays() public {
        assertEq(usdc.balanceOf(address(acct)), 0);
        vm.prank(guardian);
        acct.fund(perm, 10e6);
        assertEq(usdc.balanceOf(address(acct)), 10e6);
        assertEq(usdc.balanceOf(baseAccount), 990e6);

        this.execExternal(PAYER, _pay(vendor, 10e6));
        assertEq(usdc.balanceOf(vendor), 10e6);
        (uint256 used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 10e6, "the cap counts the payment, not the funding");
    }

    function test_ownerCanFund() public {
        vm.prank(owner);
        acct.fund(perm, 5e6);
        assertEq(usdc.balanceOf(address(acct)), 5e6);
    }

    function test_strangerCannotFund() public {
        vm.prank(stranger);
        vm.expectRevert(KillswitchAccount.NotOwnerOrGuardian.selector);
        acct.fund(perm, 5e6);
    }

    function test_agentKeyCannotFund() public {
        vm.prank(vm.addr(agentPk));
        vm.expectRevert(KillswitchAccount.NotOwnerOrGuardian.selector);
        acct.fund(perm, 5e6);
    }

    function test_onlyTheNamedSource() public {
        // a permission from another account the owner never named
        address other = makeAddr("other");
        usdc.mint(other, 100e6);
        vm.prank(other);
        usdc.approve(address(spm), type(uint256).max);
        ISpendPermissionManager.SpendPermission memory p = perm;
        p.account = other;
        vm.prank(other);
        spm.approve(p);
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.fund(p, 5e6);
    }

    function test_ownerStopsFunding() public {
        vm.prank(owner);
        acct.setFundingSource(address(usdc), address(0));
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.fund(perm, 5e6);
    }

    function test_onlyOwnerNamesTheSource() public {
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.NotOwner.selector);
        acct.setFundingSource(address(usdc), stranger);
    }

    function test_coinbaseAllowanceIsTheOuterLimit() public {
        vm.prank(guardian);
        acct.fund(perm, 25e6);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(MockSpendPermissionManager.ExceededSpendPermission.selector, 35e6, 30e6));
        acct.fund(perm, 10e6);
        // the next period it can pull again
        vm.warp(block.timestamp + 1 days);
        vm.prank(guardian);
        acct.fund(perm, 10e6);
        assertEq(usdc.balanceOf(address(acct)), 35e6);
    }

    function test_revokedInCoinbaseStopsFunding() public {
        vm.prank(baseAccount);
        spm.revoke(perm);
        vm.prank(guardian);
        vm.expectRevert(MockSpendPermissionManager.UnauthorizedSpendPermission.selector);
        acct.fund(perm, 5e6);
    }

    function test_agentCannotFundItself() public {
        // the one self-call an agent may make is an x402 approval; fund is not it
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(acct), 0, abi.encodeCall(acct.fund, (perm, 5e6)));
        vm.expectRevert(KillswitchAccount.SelfCallForbidden.selector);
        this.execExternal(PAYER, c);
    }

    function test_agentCannotBeGivenCoinbasesManager() public {
        // a rule on the manager would let an agent pull money in within its own op and offset what it sends out
        KillswitchAccount.CallRule[] memory r = new KillswitchAccount.CallRule[](1);
        r[0] = KillswitchAccount.CallRule(address(spm), spm.spend.selector);
        KillswitchAccount.SpendLimit[] memory l = new KillswitchAccount.SpendLimit[](0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CallNotAllowed.selector, address(spm), spm.spend.selector));
        acct.grant(keccak256("sneaky"), "sneaky", vm.addr(agentPk), uint48(block.timestamp + 1 days), r, l);
    }

    // ---------------------------------------------------------------- the guardian's dry run
    function test_simulateFundedSeesThePayment() public {
        (ISpendPermissionManager.SpendPermission[] memory ps, uint160[] memory vs) = _one(perm, 12e6);
        uint256[] memory outflows = new uint256[](1);
        outflows[0] = 12e6;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.SimulationResult.selector, outflows));
        acct.simulateFunded(PAYER, _pay(vendor, 12e6), ps, vs);
        // a dry run: nothing moved
        assertEq(usdc.balanceOf(baseAccount), 1000e6);
        assertEq(usdc.balanceOf(address(acct)), 0);
    }

    function test_simulateFundedStillEnforcesTheCap() public {
        // funding can't lift an agent over its own cap: 30 pulled, 60 asked to leave, cap 50
        vm.prank(guardian);
        acct.fund(perm, 30e6);
        (ISpendPermissionManager.SpendPermission[] memory ps, uint160[] memory vs) = _one(perm, 30e6);
        vm.warp(block.timestamp + 1 days); // a fresh Coinbase period, so the pull itself is allowed
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CapExceeded.selector, address(usdc), 60e6, 50e6));
        acct.simulateFunded(PAYER, _pay(vendor, 60e6), ps, vs);
    }

    function test_simulateFundedNeedsANamedSource() public {
        vm.prank(owner);
        acct.setFundingSource(address(usdc), address(0));
        (ISpendPermissionManager.SpendPermission[] memory ps, uint160[] memory vs) = _one(perm, 5e6);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.simulateFunded(PAYER, _pay(vendor, 5e6), ps, vs);
    }

    /// Whatever the guardian pulls in, an agent can't send out more than its cap in a period.
    function testFuzz_fundingNeverLiftsTheCap(uint96 pulled, uint96 sent) public {
        pulled = uint96(bound(pulled, 1, 30e6));
        sent = uint96(bound(sent, 1, 80e6));
        vm.prank(guardian);
        acct.fund(perm, pulled);
        // more than was pulled in, over the cap, or (without a guardian co-signature) over the co-sign line: refused
        if (sent > pulled || sent > 50e6 || sent > 20e6) {
            vm.expectRevert();
            this.execExternal(PAYER, _pay(vendor, sent));
            assertEq(usdc.balanceOf(vendor), 0);
        } else {
            this.execExternal(PAYER, _pay(vendor, sent));
            assertEq(usdc.balanceOf(vendor), sent);
        }
    }
}
