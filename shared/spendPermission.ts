// Coinbase spend permissions (Base Account): a Base Account lets a spender take up to an allowance of one token per
// period, through Coinbase's SpendPermissionManager. A Killswitch wallet can be that spender, so the owner's money
// stays in their Base Account until a payment needs it. https://github.com/coinbase/spend-permissions
import type { Address, Hex } from "viem";

/** Coinbase's SpendPermissionManager: the same address on Base, Base Sepolia and the other networks it is on. */
export const SPEND_PERMISSION_MANAGER: Address = "0xf85210B21cC50302F477BA56686d2019dC9b67Ad";

export type SpendPermission = {
  account: Address;
  spender: Address;
  token: Address;
  allowance: bigint;
  period: number;
  start: number;
  end: number;
  salt: bigint;
  extraData: Hex;
};

/** The JSON form (big numbers as strings), as the web app and the Base Account SDK pass it around. */
export type SpendPermissionWire = Omit<SpendPermission, "allowance" | "salt" | "period" | "start" | "end"> & {
  allowance: string;
  salt: string;
  period: number | string;
  start: number | string;
  end: number | string;
};

export const permissionToWire = (p: SpendPermission): SpendPermissionWire => ({ ...p, allowance: p.allowance.toString(), salt: p.salt.toString() });
export const permissionFromWire = (p: SpendPermissionWire): SpendPermission => ({
  account: p.account,
  spender: p.spender,
  token: p.token,
  allowance: BigInt(p.allowance),
  period: Number(p.period),
  start: Number(p.start),
  end: Number(p.end),
  salt: BigInt(p.salt),
  extraData: (p.extraData || "0x") as Hex,
});

const permissionTuple = {
  type: "tuple",
  name: "spendPermission",
  components: [
    { name: "account", type: "address" },
    { name: "spender", type: "address" },
    { name: "token", type: "address" },
    { name: "allowance", type: "uint160" },
    { name: "period", type: "uint48" },
    { name: "start", type: "uint48" },
    { name: "end", type: "uint48" },
    { name: "salt", type: "uint256" },
    { name: "extraData", type: "bytes" },
  ],
} as const;

/** The parts of Coinbase's SpendPermissionManager Killswitch uses. */
export const SpendPermissionManagerAbi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [permissionTuple], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "approveWithSignature", stateMutability: "nonpayable",
    inputs: [permissionTuple, { name: "signature", type: "bytes" }], outputs: [{ type: "bool" }],
  },
  { type: "function", name: "revoke", stateMutability: "nonpayable", inputs: [permissionTuple], outputs: [] },
  { type: "function", name: "isApproved", stateMutability: "view", inputs: [permissionTuple], outputs: [{ type: "bool" }] },
  { type: "function", name: "isValid", stateMutability: "view", inputs: [permissionTuple], outputs: [{ type: "bool" }] },
  { type: "function", name: "getHash", stateMutability: "view", inputs: [permissionTuple], outputs: [{ type: "bytes32" }] },
  {
    type: "function", name: "getCurrentPeriod", stateMutability: "view", inputs: [permissionTuple],
    outputs: [{ type: "tuple", components: [{ name: "start", type: "uint48" }, { name: "end", type: "uint48" }, { name: "spend", type: "uint160" }] }],
  },
  { type: "error", name: "UnauthorizedSpendPermission", inputs: [] },
  { type: "error", name: "ExceededSpendPermission", inputs: [{ name: "value", type: "uint256" }, { name: "allowance", type: "uint256" }] },
  { type: "error", name: "BeforeSpendPermissionStart", inputs: [{ name: "currentTimestamp", type: "uint48" }, { name: "start", type: "uint48" }] },
  { type: "error", name: "AfterSpendPermissionEnd", inputs: [{ name: "currentTimestamp", type: "uint48" }, { name: "end", type: "uint48" }] },
  { type: "error", name: "InvalidSender", inputs: [{ name: "sender", type: "address" }, { name: "expected", type: "address" }] },
  { type: "error", name: "InvalidSignature", inputs: [] },
  { type: "error", name: "ZeroValue", inputs: [] },
] as const;

/** Coinbase's smart wallet factory (the contract behind a Base Account): same address on Base and Base Sepolia. */
export const COINBASE_SMART_WALLET_FACTORY: Address = "0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a";

export const CoinbaseSmartWalletFactoryAbi = [
  { type: "function", name: "createAccount", stateMutability: "payable", inputs: [{ name: "owners", type: "bytes[]" }, { name: "nonce", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getAddress", stateMutability: "view", inputs: [{ name: "owners", type: "bytes[]" }, { name: "nonce", type: "uint256" }], outputs: [{ type: "address" }] },
] as const;

export const CoinbaseSmartWalletAbi = [
  { type: "function", name: "execute", stateMutability: "payable", inputs: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }], outputs: [] },
] as const;

// ------------------------------------------------------------------ MetaMask (Delegation Framework, Advanced Permissions)
/** MetaMask's DelegationManager (Delegation Framework v1.3): the same address on the networks it supports. */
export const DELEGATION_MANAGER: Address = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";
/** MetaMask's ERC20PeriodTransferEnforcer: the caveat behind an "ERC-20 periodic" Advanced Permission. */
export const ERC20_PERIOD_TRANSFER_ENFORCER: Address = "0x474e3Ae7E169e940607cC624Da8A15Eb120139aB";

/** The DelegationManager's Delegation struct, for reading a permission context: abi.encode(Delegation[]), leaf first. */
export const DelegationTuple = {
  type: "tuple",
  components: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "tuple[]", components: [{ name: "enforcer", type: "address" }, { name: "terms", type: "bytes" }, { name: "args", type: "bytes" }] },
    { name: "salt", type: "uint256" },
    { name: "signature", type: "bytes" },
  ],
} as const;

export const DelegationManagerAbi = [
  { type: "function", name: "getDelegationHash", stateMutability: "pure", inputs: [{ ...DelegationTuple, name: "_input" }], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "disabledDelegations", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "error", name: "InvalidDelegate", inputs: [] },
  { type: "error", name: "InvalidDelegator", inputs: [] },
  { type: "error", name: "CannotUseADisabledDelegation", inputs: [] },
  { type: "error", name: "InvalidERC1271Signature", inputs: [] },
  { type: "error", name: "InvalidEOASignature", inputs: [] },
  { type: "error", name: "InvalidAuthority", inputs: [] },
] as const;

export const Erc20PeriodEnforcerAbi = [
  {
    type: "function", name: "getAvailableAmount", stateMutability: "view",
    inputs: [{ name: "_delegationHash", type: "bytes32" }, { name: "_delegationManager", type: "address" }, { name: "_terms", type: "bytes" }],
    outputs: [{ name: "availableAmount_", type: "uint256" }, { name: "isNewPeriod_", type: "bool" }, { name: "currentPeriod_", type: "uint256" }],
  },
  {
    type: "function", name: "getTermsInfo", stateMutability: "pure", inputs: [{ name: "_terms", type: "bytes" }],
    outputs: [{ name: "token_", type: "address" }, { name: "periodAmount_", type: "uint256" }, { name: "periodDuration_", type: "uint256" }, { name: "startDate_", type: "uint256" }],
  },
] as const;
