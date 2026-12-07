// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OFT} from "@layerzerolabs/oft-evm/contracts/OFT.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title KillToken ($KILL)
/// @notice Killswitch's token, one token across chains as a LayerZero OFT (Omnichain Fungible Token). The whole supply
///         is minted once, on the home chain (Base), at deployment; on every other chain the contract starts at zero and
///         holds only what is sent there. Sending burns on the source chain and mints the same amount on the
///         destination, so the total across all chains never changes. There is no mint function: nobody, the owner
///         included, can create more.
/// @dev    The owner (a multisig in production) manages LayerZero settings only: which chains it trusts (setPeer), its
///         verifiers and executor (through the LayerZero endpoint, as the OApp's delegate) and enforced gas options. It
///         can't move anyone's tokens. A misconfigured peer is the one way an OFT is put at risk, so mainnet changes
///         go through the multisig.
contract KillToken is OFT {
    /// @param name_ e.g. "Killswitch"
    /// @param symbol_ e.g. "KILL"
    /// @param lzEndpoint LayerZero EndpointV2 on this chain
    /// @param owner_ owner and LayerZero delegate (the team multisig on mainnet)
    /// @param supplyTo where the whole supply goes on the home chain (zero address on other chains)
    /// @param supply whole supply in base units on the home chain; 0 on every other chain
    constructor(
        string memory name_,
        string memory symbol_,
        address lzEndpoint,
        address owner_,
        address supplyTo,
        uint256 supply
    ) OFT(name_, symbol_, lzEndpoint, owner_) Ownable(owner_) {
        if (supply > 0) _mint(supplyTo, supply);
    }
}
