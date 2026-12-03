// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {KillswitchAccount} from "../src/KillswitchAccount.sol";
import {KillswitchFactory} from "../src/KillswitchFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockDEX} from "../src/mocks/MockDEX.sol";

/// A fake token that claims USDC's EIP-712 domain (name, version and domain separator), to try to borrow its digests.
contract EvilToken {
    MockERC20 immutable real;

    constructor(MockERC20 real_) {
        real = real_;
    }

    function name() external view returns (string memory) {
        return real.name();
    }

    function version() external view returns (string memory) {
        return real.version();
    }

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return real.DOMAIN_SEPARATOR();
    }

    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }
}

contract KillswitchAccountTest is Test {
    KillswitchFactory factory;
    KillswitchAccount acct;
    MockERC20 usdc;
    MockERC20 weth;
    MockDEX dex;

    address owner = makeAddr("owner");
    uint256 guardianPk = 0xA11CE;
    address guardian;
    uint256 agentPk = 0xB0B;
    address agentKey;
    address attacker = makeAddr("attacker");
    address vendor = makeAddr("vendor");

    bytes32 constant TRADER = keccak256("trader");
    bytes32 constant PAYER = keccak256("payer");

    function setUp() public {
        guardian = vm.addr(guardianPk);
        agentKey = vm.addr(agentPk);
        usdc = new MockERC20("USD Coin", "USDC", 6);
        weth = new MockERC20("Wrapped Ether", "WETH", 18);
        dex = new MockDEX(usdc, weth, 3000e6);
        weth.mint(address(dex), 1000 ether);
        usdc.mint(address(dex), 1_000_000e6);

        factory = new KillswitchFactory();
        vm.prank(owner);
        acct = KillswitchAccount(payable(factory.createAccount(guardian, bytes32(0))));
        usdc.mint(address(acct), 1000e6);

        // trader: approve + swap USDC, capped 100/day, cosign above 50
        KillswitchAccount.CallRule[] memory rules = new KillswitchAccount.CallRule[](2);
        rules[0] = KillswitchAccount.CallRule(address(usdc), usdc.approve.selector);
        rules[1] = KillswitchAccount.CallRule(address(dex), dex.swapExactIn.selector);
        KillswitchAccount.SpendLimit[] memory lims = new KillswitchAccount.SpendLimit[](1);
        lims[0] = KillswitchAccount.SpendLimit(address(usdc), 100e6, 50e6, 1 days);
        vm.prank(owner);
        acct.grant(TRADER, "trader", agentKey, uint48(block.timestamp + 7 days), rules, lims);

        // payer: USDC transfer, capped 50/day, cosign above 20
        KillswitchAccount.CallRule[] memory r2 = new KillswitchAccount.CallRule[](1);
        r2[0] = KillswitchAccount.CallRule(address(usdc), usdc.transfer.selector);
        KillswitchAccount.SpendLimit[] memory l2 = new KillswitchAccount.SpendLimit[](1);
        l2[0] = KillswitchAccount.SpendLimit(address(usdc), 50e6, 20e6, 1 days);
        vm.prank(owner);
        acct.grant(PAYER, "payer", agentKey, uint48(block.timestamp + 7 days), r2, l2);
    }

    // ---------------------------------------------------------------- helpers
    function _swapCalls(uint256 amt) internal view returns (KillswitchAccount.Call[] memory c) {
        c = new KillswitchAccount.Call[](2);
        c[0] = KillswitchAccount.Call(address(usdc), 0, abi.encodeCall(usdc.approve, (address(dex), amt)));
        c[1] = KillswitchAccount.Call(address(dex), 0, abi.encodeCall(dex.swapExactIn, (address(usdc), amt, 0)));
    }

    function _payCalls(address to, uint256 amt) internal view returns (KillswitchAccount.Call[] memory c) {
        c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(usdc), 0, abi.encodeCall(usdc.transfer, (to, amt)));
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _exec(bytes32 id, KillswitchAccount.Call[] memory calls, bool cosign) internal {
        (KillswitchAccount.Agent memory a,) = acct.getAgent(id);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 d = acct.opDigest(id, calls, a.nonce, deadline);
        acct.executeAsAgent(id, calls, deadline, _sign(agentPk, d), cosign ? _sign(guardianPk, d) : bytes(""));
    }

    // ---------------------------------------------------------------- happy path
    function test_agentSwapWithinCap() public {
        _exec(TRADER, _swapCalls(40e6), false);
        assertEq(usdc.balanceOf(address(acct)), 960e6);
        assertGt(weth.balanceOf(address(acct)), 0);
        (uint256 used, uint256 max,) = acct.spent(TRADER, address(usdc));
        assertEq(used, 40e6);
        assertEq(max, 100e6);
    }

    function test_ownerAlwaysHasFullAccess() public {
        vm.prank(owner);
        acct.killAll();
        vm.prank(owner);
        acct.execute(_payCalls(owner, 1000e6));
        assertEq(usdc.balanceOf(owner), 1000e6);
    }

    // ---------------------------------------------------------------- caps
    function test_capExceededReverts() public {
        _exec(TRADER, _swapCalls(45e6), false);
        _exec(TRADER, _swapCalls(45e6), false);
        KillswitchAccount.Call[] memory c = _swapCalls(20e6);
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CapExceeded.selector, address(usdc), 110e6, 100e6));
        this.execExternal(TRADER, c, false);
    }

    function test_drainAttemptBlocked() public {
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CapExceeded.selector, address(usdc), 1000e6, 50e6));
        this.execExternal(PAYER, _payCalls(attacker, 1000e6), true);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    function test_windowResetsAfterPeriod() public {
        _exec(PAYER, _payCalls(vendor, 20e6), false);
        _exec(PAYER, _payCalls(vendor, 20e6), false);
        vm.expectRevert();
        this.execExternal(PAYER, _payCalls(vendor, 20e6), false);
        vm.warp(block.timestamp + 1 days + 1);
        _exec(PAYER, _payCalls(vendor, 20e6), false);
        assertEq(usdc.balanceOf(vendor), 60e6);
    }

    // ---------------------------------------------------------------- allowlist
    function test_callNotAllowed() public {
        // trader may not call transfer
        vm.expectRevert(
            abi.encodeWithSelector(KillswitchAccount.CallNotAllowed.selector, address(usdc), usdc.transfer.selector)
        );
        this.execExternal(TRADER, _payCalls(attacker, 1e6), false);
    }

    function test_danglingAllowanceBlocked() public {
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(usdc), 0, abi.encodeCall(usdc.approve, (address(dex), type(uint256).max)));
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.DanglingAllowance.selector, address(usdc), address(dex)));
        this.execExternal(TRADER, c, false);
    }

    function test_approveToOutsiderBlocked() public {
        // an allowance to an address outside the agent's rules could be drained later via transferFrom
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(usdc), 0, abi.encodeCall(usdc.approve, (attacker, type(uint256).max)));
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.SpenderNotAllowed.selector, address(usdc), attacker));
        this.execExternal(TRADER, c, false);
        assertEq(usdc.allowance(address(acct), attacker), 0);
    }

    function test_cannotGrantUncappedTokenRule() public {
        KillswitchAccount.CallRule[] memory rules = new KillswitchAccount.CallRule[](1);
        rules[0] = KillswitchAccount.CallRule(address(weth), weth.transfer.selector);
        KillswitchAccount.SpendLimit[] memory lims = new KillswitchAccount.SpendLimit[](1);
        lims[0] = KillswitchAccount.SpendLimit(address(usdc), 1e6, 1e6, 1 days);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.UncappedTokenRule.selector, address(weth)));
        acct.grant(keccak256("x"), "x", agentKey, uint48(block.timestamp + 1 days), rules, lims);
    }

    // ---------------------------------------------------------------- co-sign
    function test_cosignRequiredAboveThreshold() public {
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CosignRequired.selector, address(usdc), 30e6, 20e6));
        this.execExternal(PAYER, _payCalls(vendor, 30e6), false);
        _exec(PAYER, _payCalls(vendor, 30e6), true);
        assertEq(usdc.balanceOf(vendor), 30e6);
    }

    function test_badGuardianSigRejected() public {
        KillswitchAccount.Call[] memory c = _payCalls(vendor, 30e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 d = acct.opDigest(PAYER, c, 0, deadline);
        vm.expectRevert(KillswitchAccount.BadGuardianSignature.selector);
        acct.executeAsAgent(PAYER, c, deadline, _sign(agentPk, d), _sign(0xBAD, d));
    }

    // ---------------------------------------------------------------- signatures
    function test_badAgentSigRejected() public {
        KillswitchAccount.Call[] memory c = _payCalls(vendor, 1e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 d = acct.opDigest(PAYER, c, 0, deadline);
        vm.expectRevert(KillswitchAccount.BadAgentSignature.selector);
        acct.executeAsAgent(PAYER, c, deadline, _sign(0xBAD, d), "");
    }

    function test_replayRejected() public {
        KillswitchAccount.Call[] memory c = _payCalls(vendor, 1e6);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 d = acct.opDigest(PAYER, c, 0, deadline);
        bytes memory sig = _sign(agentPk, d);
        acct.executeAsAgent(PAYER, c, deadline, sig, "");
        vm.expectRevert(KillswitchAccount.BadAgentSignature.selector);
        acct.executeAsAgent(PAYER, c, deadline, sig, "");
    }

    function test_deadline() public {
        KillswitchAccount.Call[] memory c = _payCalls(vendor, 1e6);
        uint256 deadline = block.timestamp + 10;
        bytes32 d = acct.opDigest(PAYER, c, 0, deadline);
        vm.warp(block.timestamp + 11);
        vm.expectRevert(KillswitchAccount.DeadlinePassed.selector);
        acct.executeAsAgent(PAYER, c, deadline, _sign(agentPk, d), "");
    }

    // ---------------------------------------------------------------- stop controls
    function test_guardianPauseOnlyOwnerUnpause() public {
        vm.prank(guardian);
        acct.pause(PAYER);
        vm.expectRevert(KillswitchAccount.AgentIsPaused.selector);
        this.execExternal(PAYER, _payCalls(vendor, 1e6), false);
        vm.prank(guardian);
        vm.expectRevert(KillswitchAccount.NotOwner.selector);
        acct.unpause(PAYER);
        vm.prank(owner);
        acct.unpause(PAYER);
        _exec(PAYER, _payCalls(vendor, 1e6), false);
    }

    function test_guardianCannotGrantOrSpend() public {
        KillswitchAccount.CallRule[] memory rules = new KillswitchAccount.CallRule[](0);
        KillswitchAccount.SpendLimit[] memory lims = new KillswitchAccount.SpendLimit[](0);
        vm.startPrank(guardian);
        vm.expectRevert(KillswitchAccount.NotOwner.selector);
        acct.grant(keccak256("g"), "g", guardian, type(uint48).max, rules, lims);
        vm.expectRevert(KillswitchAccount.NotOwner.selector);
        acct.execute(_payCalls(guardian, 1e6));
        vm.expectRevert(KillswitchAccount.NotOwner.selector);
        acct.setGuardian(attacker);
        vm.stopPrank();
    }

    function test_strangerCannotPause() public {
        vm.prank(attacker);
        vm.expectRevert(KillswitchAccount.NotOwnerOrGuardian.selector);
        acct.pause(PAYER);
    }

    function test_killAllStopsEveryAgent() public {
        vm.prank(owner);
        acct.killAll();
        vm.expectRevert(KillswitchAccount.AgentKilled.selector);
        this.execExternal(PAYER, _payCalls(vendor, 1e6), false);
        vm.expectRevert(KillswitchAccount.AgentKilled.selector);
        this.execExternal(TRADER, _swapCalls(1e6), false);
    }

    function test_revoke() public {
        vm.prank(owner);
        acct.revoke(PAYER);
        vm.expectRevert(KillswitchAccount.UnknownAgent.selector);
        this.execExternal(PAYER, _payCalls(vendor, 1e6), false);
    }

    function test_expiry() public {
        vm.warp(block.timestamp + 8 days);
        vm.expectRevert(KillswitchAccount.PermissionExpired.selector);
        this.execExternal(PAYER, _payCalls(vendor, 1e6), false);
    }

    // ---------------------------------------------------------------- simulation
    function test_simulateRevertsWithOutflowsAndKeepsNoState() public {
        uint256[] memory expected = new uint256[](1);
        expected[0] = 10e6;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.SimulationResult.selector, expected));
        acct.simulate(PAYER, _payCalls(vendor, 10e6));
        assertEq(usdc.balanceOf(vendor), 0);
        (uint256 used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 0);
    }

    // ---------------------------------------------------------------- fuzz: total outflow never exceeds cap
    function testFuzz_outflowNeverExceedsCap(uint96[6] memory amts) public {
        uint256 total;
        for (uint256 i; i < amts.length; ++i) {
            uint256 amt = bound(amts[i], 1, 200e6);
            try this.execExternal(PAYER, _payCalls(attacker, amt), true) {
                total += amt;
            } catch {}
        }
        assertLe(total, 50e6);
        assertEq(usdc.balanceOf(attacker), total);
    }

    // ---------------------------------------------------------------- x402 (EIP-3009 payments approved in advance)
    uint256 constant VA = 0;

    function _authCalls(address to, uint256 amt, uint256 validBefore, bytes32 nonce)
        internal
        view
        returns (KillswitchAccount.Call[] memory c)
    {
        c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(
            address(acct), 0, abi.encodeCall(acct.authorizeTransfer, (address(usdc), to, amt, VA, validBefore, nonce))
        );
    }

    /// the seller (or its facilitator) collects: the token asks the wallet, through ERC-1271
    function _collect(address to, uint256 amt, uint256 validBefore, bytes32 nonce) internal {
        vm.prank(to);
        usdc.transferWithAuthorization(address(acct), to, amt, VA, validBefore, nonce, abi.encodePacked(PAYER));
    }

    function test_x402PaymentWithinCap() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("n1")), false);
        // counted at once, before anything moves
        (uint256 used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 5e6);
        assertEq(usdc.balanceOf(vendor), 0);
        _collect(vendor, 5e6, vb, keccak256("n1"));
        assertEq(usdc.balanceOf(vendor), 5e6);
        assertEq(usdc.balanceOf(address(acct)), 995e6);
        (used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 5e6); // collecting does not count it twice
    }

    function test_x402CountsAgainstCap() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 40e6, vb, keccak256("a")), true);
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CapExceeded.selector, address(usdc), 55e6, 50e6));
        this.execExternal(PAYER, _authCalls(vendor, 15e6, vb, keccak256("b")), false);
        // and a plain transfer shares the same cap
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CapExceeded.selector, address(usdc), 51e6, 50e6));
        this.execExternal(PAYER, _payCalls(vendor, 11e6), false);
    }

    function test_x402CosignAboveThreshold() public {
        uint256 vb = block.timestamp + 10 minutes;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CosignRequired.selector, address(usdc), 30e6, 20e6));
        this.execExternal(PAYER, _authCalls(vendor, 30e6, vb, keccak256("c")), false);
        _exec(PAYER, _authCalls(vendor, 30e6, vb, keccak256("c")), true);
        _collect(vendor, 30e6, vb, keccak256("c"));
        assertEq(usdc.balanceOf(vendor), 30e6);
    }

    function test_x402OnlyTheExactPaymentIsValid() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("x")), false);
        // more money, another receiver, another nonce, another deadline: none was approved
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 6e6, vb, keccak256("x"));
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(attacker, 5e6, vb, keccak256("x"));
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb, keccak256("y"));
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb + 1, keccak256("x"));
        assertEq(usdc.balanceOf(vendor), 0);
        assertEq(usdc.balanceOf(attacker), 0);
    }

    function test_x402CollectedOnlyOnce() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("once")), false);
        _collect(vendor, 5e6, vb, keccak256("once"));
        vm.expectRevert(MockERC20.AuthorizationUsedAlready.selector);
        _collect(vendor, 5e6, vb, keccak256("once"));
        assertEq(usdc.balanceOf(vendor), 5e6);
    }

    function test_x402ExpiresAtValidBefore() public {
        uint256 vb = block.timestamp + 5 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("late")), false);
        vm.warp(vb);
        vm.expectRevert(MockERC20.AuthorizationExpired.selector);
        _collect(vendor, 5e6, vb, keccak256("late"));
    }

    function test_x402NeedsTheTransferRule() public {
        // the trader may approve and swap, not pay: it may not approve an x402 payment either
        uint256 vb = block.timestamp + 10 minutes;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.CallNotAllowed.selector, address(usdc), usdc.transfer.selector));
        this.execExternal(TRADER, _authCalls(vendor, 1e6, vb, keccak256("t")), false);
    }

    function test_x402WindowIsShort() public {
        vm.expectRevert(KillswitchAccount.AuthorizationWindow.selector);
        this.execExternal(PAYER, _authCalls(vendor, 1e6, block.timestamp + 2 hours, keccak256("w")), false);
        vm.expectRevert(KillswitchAccount.AuthorizationWindow.selector);
        this.execExternal(PAYER, _authCalls(vendor, 1e6, block.timestamp, keccak256("w")), false);
    }

    function test_x402VoidOncePaused() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("p")), false);
        vm.prank(guardian);
        acct.pause(PAYER);
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb, keccak256("p"));
        vm.prank(owner);
        acct.unpause(PAYER);
        _collect(vendor, 5e6, vb, keccak256("p")); // still within its window once resumed
        assertEq(usdc.balanceOf(vendor), 5e6);
    }

    function test_x402VoidAfterKillAll() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("k")), false);
        vm.prank(owner);
        acct.killAll();
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb, keccak256("k"));
    }

    function test_x402VoidAfterRevokeAndRegrant() public {
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("r")), false);
        vm.prank(owner);
        acct.revoke(PAYER);
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb, keccak256("r"));
        // granted again under a new key: the old approval stays void
        KillswitchAccount.CallRule[] memory r2 = new KillswitchAccount.CallRule[](1);
        r2[0] = KillswitchAccount.CallRule(address(usdc), usdc.transfer.selector);
        KillswitchAccount.SpendLimit[] memory l2 = new KillswitchAccount.SpendLimit[](1);
        l2[0] = KillswitchAccount.SpendLimit(address(usdc), 50e6, 20e6, 1 days);
        vm.prank(owner);
        acct.grant(PAYER, "payer", vm.addr(0xC0DE), uint48(block.timestamp + 7 days), r2, l2);
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(vendor, 5e6, vb, keccak256("r"));
    }

    function test_x402AnyVerifierMayAsk() public {
        // an x402 facilitator checks the "signature" before it collects, often through a helper contract
        uint256 vb = block.timestamp + 10 minutes;
        _exec(PAYER, _authCalls(vendor, 5e6, vb, keccak256("tok")), false);
        bytes32 d = acct.authorizationDigest(address(usdc), vendor, 5e6, VA, vb, keccak256("tok"));
        vm.prank(address(usdc));
        assertEq(acct.isValidSignature(d, ""), bytes4(0x1626ba7e));
        vm.prank(makeAddr("facilitator-helper"));
        assertEq(acct.isValidSignature(d, ""), bytes4(0x1626ba7e));
        // nothing else is ever "signed"
        assertEq(acct.isValidSignature(keccak256("anything"), ""), bytes4(0xffffffff));
        // and the approval is only good for that token: the same payment in WETH was never approved
        assertTrue(acct.authorizationDigest(address(weth), vendor, 5e6, VA, vb, keccak256("tok")) != d);
    }

    function test_x402FakeTokenCannotPassAsUsdc() public {
        // the owner was tricked into allowing payments in a fake token that reports USDC's EIP-712 domain:
        // approving a "payment" in it would otherwise yield a digest USDC accepts, charged to the fake's cap
        EvilToken evil = new EvilToken(usdc);
        KillswitchAccount.CallRule[] memory r = new KillswitchAccount.CallRule[](1);
        r[0] = KillswitchAccount.CallRule(address(evil), usdc.transfer.selector);
        KillswitchAccount.SpendLimit[] memory l = new KillswitchAccount.SpendLimit[](1);
        l[0] = KillswitchAccount.SpendLimit(address(evil), type(uint128).max, type(uint128).max, 1 days);
        bytes32 EVIL = keccak256("evil");
        vm.prank(owner);
        acct.grant(EVIL, "evil", agentKey, uint48(block.timestamp + 1 days), r, l);

        uint256 vb = block.timestamp + 10 minutes;
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(
            address(acct), 0, abi.encodeCall(acct.authorizeTransfer, (address(evil), attacker, 1000e6, VA, vb, keccak256("e")))
        );
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.TokenDomainMismatch.selector, address(evil)));
        this.execExternal(EVIL, c, false);
        vm.expectRevert(MockERC20.InvalidSignature.selector);
        _collect(attacker, 1000e6, vb, keccak256("e"));
        assertEq(usdc.balanceOf(attacker), 0);
    }

    function test_x402NotCallableDirectly() public {
        vm.expectRevert(KillswitchAccount.AgentOnly.selector);
        acct.authorizeTransfer(address(usdc), vendor, 1e6, 0, block.timestamp + 60, bytes32(0));
    }

    function test_otherSelfCallsStillForbidden() public {
        KillswitchAccount.Call[] memory c = new KillswitchAccount.Call[](1);
        c[0] = KillswitchAccount.Call(address(acct), 0, abi.encodeCall(acct.revoke, (TRADER)));
        vm.expectRevert(KillswitchAccount.SelfCallForbidden.selector);
        this.execExternal(PAYER, c, false);
    }

    function test_x402SimulateCountsIt() public {
        uint256[] memory expected = new uint256[](1);
        expected[0] = 7e6;
        vm.expectRevert(abi.encodeWithSelector(KillswitchAccount.SimulationResult.selector, expected));
        acct.simulate(PAYER, _authCalls(vendor, 7e6, block.timestamp + 10 minutes, keccak256("s")));
        (uint256 used,,) = acct.spent(PAYER, address(usdc));
        assertEq(used, 0);
    }

    /// fuzz: transfers and x402 payments together never move more than the cap
    function testFuzz_x402AndTransfersNeverExceedCap(uint96[6] memory amts, bool[6] memory viaX402) public {
        uint256 total;
        uint256 vb = block.timestamp + 10 minutes;
        for (uint256 i; i < amts.length; ++i) {
            uint256 amt = bound(amts[i], 1, 200e6);
            if (viaX402[i]) {
                bytes32 nonce = keccak256(abi.encode(i));
                try this.execExternal(PAYER, _authCalls(attacker, amt, vb, nonce), true) {
                    _collect(attacker, amt, vb, nonce);
                    total += amt;
                } catch {}
            } else {
                try this.execExternal(PAYER, _payCalls(attacker, amt), true) {
                    total += amt;
                } catch {}
            }
        }
        assertLe(total, 50e6);
        assertEq(usdc.balanceOf(attacker), total);
    }

    function execExternal(bytes32 id, KillswitchAccount.Call[] memory calls, bool cosign) external {
        _exec(id, calls, cosign);
    }
}
