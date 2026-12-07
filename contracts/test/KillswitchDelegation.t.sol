// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {KillswitchAccount, ISpendPermissionManager, MMDelegation, MMCaveat} from "../src/KillswitchAccount.sol";
import {KillswitchFactory} from "../src/KillswitchFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockDelegationManager, MockMetaMaskAccount} from "../src/mocks/MockDelegationManager.sol";

/// Funding a Killswitch wallet from the owner's MetaMask account (Advanced Permissions / delegations): the money stays
/// in MetaMask until a payment needs it, and the agents' caps count exactly what leaves the Killswitch wallet.
contract KillswitchDelegationTest is Test {
    KillswitchAccount acct;
    MockERC20 usdc;
    MockDelegationManager dm;
    MockMetaMaskAccount mm; // the owner's MetaMask account

    address owner = makeAddr("owner");
    uint256 guardianPk = 0xA11CE;
    address guardian;
    uint256 agentPk = 0xB0B;
    address vendor = makeAddr("vendor");
    bytes32 constant PAYER = keccak256("payer");
    address constant DM = 0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3;

    MMDelegation grantToWallet; // MetaMask -> Killswitch wallet, at most 30 USDC a day
    bytes context;

    function setUp() public {
        guardian = vm.addr(guardianPk);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        vm.etch(DM, address(new MockDelegationManager()).code);
        dm = MockDelegationManager(DM);
        mm = new MockMetaMaskAccount(DM);

        KillswitchFactory factory = new KillswitchFactory();
        vm.prank(owner);
        acct = KillswitchAccount(payable(factory.createAccount(guardian, bytes32(0))));

        KillswitchAccount.CallRule[] memory r = new KillswitchAccount.CallRule[](1);
        r[0] = KillswitchAccount.CallRule(address(usdc), usdc.transfer.selector);
        KillswitchAccount.SpendLimit[] memory l = new KillswitchAccount.SpendLimit[](1);
        l[0] = KillswitchAccount.SpendLimit(address(usdc), 50e6, 20e6, 1 days);
        vm.prank(owner);
        acct.grant(PAYER, "payer", vm.addr(agentPk), uint48(block.timestamp + 7 days), r, l);

        usdc.mint(address(mm), 1000e6);
        MMCaveat[] memory caveats = new MMCaveat[](1);
        caveats[0] = MMCaveat(address(0xE1), abi.encodePacked(address(usdc), uint256(30e6), uint256(1 days), block.timestamp), "");
        grantToWallet = MMDelegation({delegate: address(acct), delegator: address(mm), authority: bytes32(type(uint256).max), caveats: caveats, salt: 1, signature: ""});
        mm.call(DM, abi.encodeCall(dm.enable, (grantToWallet)));
        context = _ctx(grantToWallet);
        vm.prank(owner);
        acct.setFundingSource(address(usdc), address(mm));
    }

    function _ctx(MMDelegation memory d) internal pure returns (bytes memory) {
        MMDelegation[] memory chain = new MMDelegation[](1);
        chain[0] = d;
        return abi.encode(chain);
    }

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

    // ---------------------------------------------------------------- funding
    function test_guardianPullsFromMetaMaskThenAgentPays() public {
        vm.prank(guardian);
        acct.fundByDelegation(context, address(usdc), 10e6);
        assertEq(usdc.balanceOf(address(acct)), 10e6);
        assertEq(usdc.balanceOf(address(mm)), 990e6);
        this.execExternal(PAYER, _pay(vendor, 10e6));
        (uint256 used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 10e6, "the cap counts the payment, not the funding");
    }

    function test_strangerCannotPull() public {
        vm.prank(vendor);
        vm.expectRevert(KillswitchAccount.NotOwnerOrGuardian.selector);
        acct.fundByDelegation(context, address(usdc), 5e6);
    }

    function test_onlyTheNamedSource() public {
        vm.prank(owner);
        acct.setFundingSource(address(usdc), makeAddr("someoneElse"));
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.fundByDelegation(context, address(usdc), 5e6);
    }

    function test_delegationMustNameThisWallet() public {
        MMDelegation memory d = grantToWallet;
        d.delegate = vendor;
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.fundByDelegation(_ctx(d), address(usdc), 5e6);
    }

    function test_emptyContextRefused() public {
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.FundingNotAllowed.selector);
        acct.fundByDelegation(abi.encode(new MMDelegation[](0)), address(usdc), 5e6);
    }

    function test_metamaskLimitIsTheOuterLimit() public {
        vm.prank(guardian);
        acct.fundByDelegation(context, address(usdc), 25e6);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(MockDelegationManager.PeriodLimit.selector, 10e6, 5e6));
        acct.fundByDelegation(context, address(usdc), 10e6);
        vm.warp(block.timestamp + 1 days);
        vm.prank(guardian);
        acct.fundByDelegation(context, address(usdc), 10e6);
    }

    function test_userTurnsItOffInMetaMask() public {
        mm.call(DM, abi.encodeCall(dm.disable, (grantToWallet)));
        vm.prank(guardian);
        vm.expectRevert(MockDelegationManager.NotEnabled.selector);
        acct.fundByDelegation(context, address(usdc), 5e6);
    }

    function test_agentCannotBeGivenMetaMasksManager() public {
        KillswitchAccount.CallRule[] memory r = new KillswitchAccount.CallRule[](1);
        r[0] = KillswitchAccount.CallRule(DM, dm.redeemDelegations.selector);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CallNotAllowed.selector, DM, dm.redeemDelegations.selector));
        acct.grant(keccak256("sneaky"), "sneaky", vm.addr(agentPk), uint48(block.timestamp + 1 days), r, new KillswitchAccount.SpendLimit[](0));
    }

    function test_agentCannotPullItself() public {
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(acct), 0, abi.encodeCall(acct.fundByDelegation, (context, address(usdc), 5e6)));
        vm.expectRevert(KillswitchAccount.SelfCallForbidden.selector);
        this.execExternal(PAYER, c);
    }

    // ---------------------------------------------------------------- the guardian's dry run
    function test_simulateFundedAllSeesThePayment() public {
        bytes[] memory ctxs = new bytes[](1);
        ctxs[0] = context;
        address[] memory tokens = new address[](1);
        tokens[0] = address(usdc);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 12e6;
        uint256[] memory outflows = new uint256[](1);
        outflows[0] = 12e6;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.SimulationResult.selector, outflows));
        acct.simulateFundedAll(PAYER, _pay(vendor, 12e6), new ISpendPermissionManager.SpendPermission[](0), new uint160[](0), ctxs, tokens, amounts);
        assertEq(usdc.balanceOf(address(mm)), 1000e6, "a dry run moves nothing");
    }

    function testFuzz_metamaskFundingNeverLiftsTheCap(uint96 pulled, uint96 sent) public {
        pulled = uint96(bound(pulled, 1, 30e6));
        sent = uint96(bound(sent, 1, 80e6));
        vm.prank(guardian);
        acct.fundByDelegation(context, address(usdc), pulled);
        if (sent > pulled || sent > 20e6) {
            vm.expectRevert();
            this.execExternal(PAYER, _pay(vendor, sent));
            assertEq(usdc.balanceOf(vendor), 0);
        } else {
            this.execExternal(PAYER, _pay(vendor, sent));
            assertEq(usdc.balanceOf(vendor), sent);
        }
    }
}
