// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestHelperOz5} from "@layerzerolabs/test-devtools-evm-foundry/contracts/TestHelperOz5.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import {SendParam, MessagingFee} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {KillToken} from "../src/KillToken.sol";

/// $KILL on two chains through LayerZero's own test endpoints: the whole supply on the home chain, sends burn there and
/// mint on the other side, the total never changes, and only the owner manages the trusted chains.
contract KillTokenTest is TestHelperOz5 {
    using OptionsBuilder for bytes;

    uint32 constant BASE = 1; // home chain (Base)
    uint32 constant OTHER = 2; // another chain
    uint256 constant SUPPLY = 1_000_000_000 ether; // 1 billion, 18 decimals

    KillToken home;
    KillToken other;
    address owner = makeAddr("owner");
    address treasury = makeAddr("treasury");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public override {
        super.setUp();
        setUpEndpoints(2, LibraryType.UltraLightNode);
        home = new KillToken("Killswitch", "KILL", address(endpoints[BASE]), owner, treasury, SUPPLY);
        other = new KillToken("Killswitch", "KILL", address(endpoints[OTHER]), owner, address(0), 0);
        address[] memory oapps = new address[](2);
        oapps[0] = address(home);
        oapps[1] = address(other);
        vm.startPrank(owner);
        home.setPeer(OTHER, bytes32(uint256(uint160(address(other)))));
        other.setPeer(BASE, bytes32(uint256(uint160(address(home)))));
        vm.stopPrank();
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.prank(treasury);
        home.transfer(alice, 1_000 ether);
    }

    function _send(KillToken from, uint32 dstEid, address sender, address to, uint256 amount) internal {
        bytes memory options = OptionsBuilder.newOptions().addExecutorLzReceiveOption(80_000, 0);
        SendParam memory p = SendParam(dstEid, bytes32(uint256(uint160(to))), amount, amount, options, "", "");
        MessagingFee memory fee = from.quoteSend(p, false);
        vm.prank(sender);
        from.send{value: fee.nativeFee}(p, fee, payable(sender));
    }

    function test_wholeSupplyOnHomeChainOnly() public view {
        assertEq(home.totalSupply(), SUPPLY);
        assertEq(other.totalSupply(), 0);
        assertEq(home.decimals(), 18);
        assertEq(home.symbol(), "KILL");
    }

    function test_sendBurnsHereMintsThere() public {
        _send(home, OTHER, alice, bob, 100 ether);
        verifyPackets(OTHER, addressToBytes32(address(other)));
        assertEq(home.balanceOf(alice), 900 ether);
        assertEq(other.balanceOf(bob), 100 ether);
        assertEq(home.totalSupply() + other.totalSupply(), SUPPLY, "the total never changes");
    }

    function test_andBack() public {
        _send(home, OTHER, alice, bob, 100 ether);
        verifyPackets(OTHER, addressToBytes32(address(other)));
        _send(other, BASE, bob, alice, 40 ether);
        verifyPackets(BASE, addressToBytes32(address(home)));
        assertEq(home.balanceOf(alice), 940 ether);
        assertEq(other.balanceOf(bob), 60 ether);
        assertEq(home.totalSupply() + other.totalSupply(), SUPPLY);
    }

    function test_onlyOwnerManagesTrustedChains() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        home.setPeer(99, bytes32(uint256(1)));
    }

    function test_noOneCanMint() public {
        // there is no mint function at all: the only way tokens appear on a chain is a verified send from a trusted peer
        (bool ok,) = address(home).call(abi.encodeWithSignature("mint(address,uint256)", alice, 1 ether));
        assertFalse(ok);
    }

    function test_untrustedSenderIgnored() public {
        // a copy of the token on chain 2 that the home chain doesn't trust can't mint on it
        KillToken rogue = new KillToken("Killswitch", "KILL", address(endpoints[OTHER]), alice, alice, 1_000 ether);
        vm.prank(alice);
        rogue.setPeer(BASE, bytes32(uint256(uint160(address(home)))));
        bytes memory options = OptionsBuilder.newOptions().addExecutorLzReceiveOption(80_000, 0);
        SendParam memory p = SendParam(BASE, bytes32(uint256(uint160(alice))), 500 ether, 500 ether, options, "", "");
        MessagingFee memory fee = rogue.quoteSend(p, false);
        vm.prank(alice);
        rogue.send{value: fee.nativeFee}(p, fee, payable(alice));
        vm.expectRevert(); // home rejects: the rogue isn't its peer
        this.deliver();
        assertEq(home.totalSupply(), SUPPLY, "no tokens minted on the home chain");
    }

    function deliver() external {
        verifyPackets(BASE, addressToBytes32(address(home)));
    }

    function testFuzz_totalNeverChanges(uint96 a, uint96 b) public {
        // OFT moves whole units of its shared decimals (6) across chains; anything finer stays with the sender
        uint256 x = (bound(a, 1 ether, 1_000 ether) / 1e12) * 1e12;
        _send(home, OTHER, alice, bob, x);
        verifyPackets(OTHER, addressToBytes32(address(other)));
        uint256 y = bound(b, 0, other.balanceOf(bob));
        if (y > 1e12) {
            y = (y / 1e12) * 1e12; // OFT moves whole units of its shared decimals (6)
            _send(other, BASE, bob, alice, y);
            verifyPackets(BASE, addressToBytes32(address(home)));
        }
        assertEq(home.totalSupply() + other.totalSupply(), SUPPLY);
    }
}
