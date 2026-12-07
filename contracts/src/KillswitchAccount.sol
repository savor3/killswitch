// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/utils/cryptography/EIP712.sol";
import {IERC20} from "@openzeppelin/token/ERC20/IERC20.sol";

/// @dev An EIP-3009 token (USDC): its EIP-712 domain, which its TransferWithAuthorization digests are built on.
interface IEIP3009Token {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function name() external view returns (string memory);
    function version() external view returns (string memory);
}

/// @dev Coinbase's Spend Permission Manager: a Base Account (Coinbase smart wallet) lets a spender take up to an
///      allowance of one token per period. Same address on Base, Base Sepolia and the other networks it is on.
interface ISpendPermissionManager {
    struct SpendPermission {
        address account; // the Base Account the tokens come from
        address spender; // who may take them: here, this wallet
        address token;
        uint160 allowance; // per period
        uint48 period; // seconds
        uint48 start;
        uint48 end;
        uint256 salt;
        bytes extraData;
    }

    function spend(SpendPermission calldata spendPermission, uint160 value) external;
}

/// @dev MetaMask's Delegation Framework (ERC-7710; MetaMask Advanced Permissions, ERC-7715, are delegations): a
///      MetaMask account delegates to this wallet, with caveats such as "at most N of a token per period", and this
///      wallet redeems the delegation through the DelegationManager, which has the MetaMask account make the call.
interface IDelegationManager {
    function redeemDelegations(bytes[] calldata permissionContexts, bytes32[] calldata modes, bytes[] calldata executionCallDatas) external;
}

/// @dev The DelegationManager's own types, to read a permission context (abi.encode(Delegation[]), leaf first).
struct MMCaveat {
    address enforcer;
    bytes terms;
    bytes args;
}

struct MMDelegation {
    address delegate;
    address delegator;
    bytes32 authority;
    MMCaveat[] caveats;
    uint256 salt;
    bytes signature;
}

/// @title KillswitchAccount
/// @notice A non-custodial smart wallet. The owner keeps full control; AI agents get
///         narrow, capped, expiring permissions enforced by this contract. A guardian
///         can pause agents and co-sign large operations but can never spend or widen limits.
contract KillswitchAccount is EIP712 {
    using ECDSA for bytes32;

    // ------------------------------------------------------------------ types
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    struct CallRule {
        address target;
        bytes4 selector;
    }

    struct SpendLimit {
        address token; // address(0) = native ETH
        uint128 maxPerPeriod; // cap in token units per period
        uint128 cosignAbove; // a single op moving more than this needs a guardian co-signature
        uint32 period; // seconds
    }

    struct Agent {
        address sessionKey;
        uint48 validUntil;
        uint64 epoch;
        uint64 nonce;
        bool paused;
        bool exists;
    }

    struct Window {
        uint64 start;
        uint128 used;
    }

    /// @dev One payment an agent approved in advance (x402 / EIP-3009): whose it is, and the key and epoch it
    ///      was approved under, so revoking, re-keying or killing the agent voids it before it is collected.
    struct Authorization {
        bytes32 agentId;
        address sessionKey;
        uint64 epoch;
    }

    // ------------------------------------------------------------------ constants
    bytes32 public constant OP_TYPEHASH =
        keccak256("AgentOp(bytes32 agentId,bytes32 callsHash,uint256 nonce,uint256 deadline)");
    bytes4 private constant TRANSFER = 0xa9059cbb; // transfer(address,uint256)
    bytes4 private constant APPROVE = 0x095ea7b3; // approve(address,uint256)
    bytes4 private constant TRANSFER_FROM = 0x23b872dd; // transferFrom(address,address,uint256)
    // x402 pays with EIP-3009: the payer signs a TransferWithAuthorization and the seller pulls the USDC with it.
    bytes32 private constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes4 private constant ERC1271_MAGIC = 0x1626ba7e;
    bytes4 private constant ERC1271_INVALID = 0xffffffff;
    /// @notice The longest an approved payment stays collectable.
    uint256 public constant MAX_AUTHORIZATION_TTL = 1 hours;
    uint256 public constant MAX_LIMITS = 8;
    uint256 public constant MAX_RULES = 16;
    /// @notice Coinbase's Spend Permission Manager (canonical address), through which a Base Account funds this wallet.
    address public constant SPEND_PERMISSION_MANAGER = 0xf85210B21cC50302F477BA56686d2019dC9b67Ad;
    /// @notice MetaMask's DelegationManager (Delegation Framework v1.3, same address on its supported networks), through
    ///         which a MetaMask account funds this wallet.
    address public constant DELEGATION_MANAGER = 0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3;

    // ------------------------------------------------------------------ storage
    address public owner;
    address public guardian;
    uint64 public epoch; // bumped by killAll(): invalidates every agent at once

    mapping(bytes32 => Agent) internal _agents;
    mapping(bytes32 => CallRule[]) internal _rules;
    mapping(bytes32 => SpendLimit[]) internal _limits;
    mapping(bytes32 => mapping(address => mapping(bytes4 => bool))) internal _allowed;
    mapping(bytes32 => mapping(address => Window)) internal _windows;
    bytes32[] internal _agentIds;
    mapping(bytes32 => Authorization) internal _authorizations; // EIP-3009 digest => who approved it
    /// @notice Per token, the owner's Base Account this wallet may be funded from (zero: none). Set by the owner only.
    mapping(address => address) public fundingSource;

    bool private _locked;

    // ------------------------------------------------------------------ events
    event AgentGranted(bytes32 indexed agentId, address sessionKey, uint48 validUntil, string label);
    event AgentRevoked(bytes32 indexed agentId);
    event AgentPaused(bytes32 indexed agentId, address by);
    event AgentUnpaused(bytes32 indexed agentId);
    event KilledAll(uint64 newEpoch);
    event GuardianChanged(address guardian);
    event AgentExecuted(bytes32 indexed agentId, uint64 nonce, address submitter, bool cosigned, uint256[] outflows);
    event OwnerExecuted(uint256 calls);
    event FundingSourceSet(address indexed token, address source);
    event Funded(address indexed token, address indexed source, uint256 value, address by);
    event TransferAuthorized(
        bytes32 indexed agentId, address indexed token, address indexed to, uint256 value, uint256 validBefore, bytes32 nonce, bytes32 digest
    );

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error NotOwnerOrGuardian();
    error UnknownAgent();
    error AgentIsPaused();
    error AgentKilled();
    error PermissionExpired();
    error DeadlinePassed();
    error BadAgentSignature();
    error CallNotAllowed(address target, bytes4 selector);
    error SelfCallForbidden();
    error NativeValueNotAllowed();
    error UncappedTokenRule(address token);
    error CapExceeded(address token, uint256 used, uint256 max);
    error CosignRequired(address token, uint256 outflow, uint256 threshold);
    error BadGuardianSignature();
    error DanglingAllowance(address token, address spender);
    error SpenderNotAllowed(address token, address spender);
    error CallFailed(uint256 index, bytes reason);
    error TooMany();
    error BadPeriod();
    error Reentrancy();
    error SimulationResult(uint256[] outflows);
    error AuthorizationWindow();
    error AgentOnly();
    error TokenDomainMismatch(address token);
    error FundingNotAllowed();
    error FundingShort(uint256 received, uint256 expected);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrancy();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address owner_, address guardian_) EIP712("Killswitch", "1") {
        owner = owner_;
        guardian = guardian_;
        emit GuardianChanged(guardian_);
    }

    receive() external payable {}

    // ================================================================== owner
    /// @notice The owner can always act directly. Killswitch never stands between an owner and their funds.
    function execute(Call[] calldata calls) external onlyOwner nonReentrant {
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
        emit OwnerExecuted(calls.length);
    }

    function grant(
        bytes32 agentId,
        string calldata label,
        address sessionKey,
        uint48 validUntil,
        CallRule[] calldata rules,
        SpendLimit[] calldata limits
    ) external onlyOwner {
        if (rules.length > MAX_RULES || limits.length > MAX_LIMITS) revert TooMany();
        if (!_agents[agentId].exists) _agentIds.push(agentId);
        _clear(agentId);

        for (uint256 i; i < limits.length; ++i) {
            if (limits[i].period == 0) revert BadPeriod();
            _limits[agentId].push(limits[i]);
        }
        for (uint256 i; i < rules.length; ++i) {
            CallRule calldata r = rules[i];
            if (r.target == address(this)) revert SelfCallForbidden();
            // an agent may not pull from the Base Account itself: money pulled in within its own op would offset what
            // it sends out, and the cap (measured by balance change) would not see that spending. Only fund() pulls.
            if (r.target == SPEND_PERMISSION_MANAGER || r.target == DELEGATION_MANAGER) revert CallNotAllowed(r.target, r.selector);
            // any token-moving selector must be on a token that is capped
            if (r.selector == TRANSFER || r.selector == APPROVE || r.selector == TRANSFER_FROM) {
                if (_limitIndex(agentId, r.target) == type(uint256).max) revert UncappedTokenRule(r.target);
            }
            _allowed[agentId][r.target][r.selector] = true;
            _rules[agentId].push(r);
        }

        _agents[agentId] = Agent({
            sessionKey: sessionKey,
            validUntil: validUntil,
            epoch: epoch,
            nonce: _agents[agentId].nonce, // keep nonce monotonic across re-grants
            paused: false,
            exists: true
        });
        emit AgentGranted(agentId, sessionKey, validUntil, label);
    }

    function revoke(bytes32 agentId) external onlyOwner {
        if (!_agents[agentId].exists) revert UnknownAgent();
        _clear(agentId);
        _agents[agentId].exists = false;
        _agents[agentId].sessionKey = address(0);
        emit AgentRevoked(agentId);
    }

    /// @notice The big red button: every agent permission dies in one transaction.
    function killAll() external onlyOwner {
        unchecked {
            epoch++;
        }
        emit KilledAll(epoch);
    }

    function pause(bytes32 agentId) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        if (!_agents[agentId].exists) revert UnknownAgent();
        _agents[agentId].paused = true;
        emit AgentPaused(agentId, msg.sender);
    }

    /// @notice Only the owner can resume an agent. Guardians can stop, never start.
    function unpause(bytes32 agentId) external onlyOwner {
        if (!_agents[agentId].exists) revert UnknownAgent();
        _agents[agentId].paused = false;
        emit AgentUnpaused(agentId);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianChanged(guardian_);
    }

    // ================================================================== funding from a Base Account
    /// @notice Name the owner's Base Account (Coinbase smart wallet) this wallet may be funded from in `token`, or
    ///         zero to stop. The Base Account must also grant this wallet a spend permission (Coinbase's popup):
    ///         both sides agree, and Coinbase's contract enforces that permission's allowance per period.
    function setFundingSource(address token, address source) external onlyOwner {
        fundingSource[token] = source;
        emit FundingSourceSet(token, source);
    }

    /// @notice Pull `value` of a token from the owner's Base Account into this wallet, through its spend permission.
    ///         The owner, or the guardian right before an agent's payment runs (so the money stays in the Base
    ///         Account until it is needed). It only ever moves the owner's money from the owner's named Base Account
    ///         into the owner's own wallet, within the allowance the Base Account granted: it spends nothing, and
    ///         the agents' caps count what then leaves this wallet, exactly as before.
    function fund(ISpendPermissionManager.SpendPermission calldata p, uint160 value) external nonReentrant {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        _fund(p, value);
    }

    /// @notice Pull `value` of `token` from the owner's MetaMask account into this wallet, by redeeming the delegation
    ///         (an Advanced Permission) it granted this wallet. Same rules as fund(): the owner or the guardian, only from
    ///         the account the owner named as the token's funding source, only into this wallet, the exact amount;
    ///         MetaMask's own caveats (its per-period limit) are enforced by MetaMask's contracts on top.
    function fundByDelegation(bytes calldata permissionContext, address token, uint256 value) external nonReentrant {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        _fundByDelegation(permissionContext, token, value);
    }

    /// @notice Dry run of an agent op as if this wallet were first funded through Coinbase spend permissions and/or
    ///         MetaMask delegations. Always reverts; state is never kept.
    function simulateFundedAll(
        bytes32 agentId,
        Call[] calldata calls,
        ISpendPermissionManager.SpendPermission[] calldata permissions,
        uint160[] calldata values,
        bytes[] calldata permissionContexts,
        address[] calldata tokens,
        uint256[] calldata amounts
    ) external nonReentrant {
        if (permissions.length != values.length || permissionContexts.length != tokens.length || tokens.length != amounts.length) {
            revert FundingNotAllowed();
        }
        for (uint256 i; i < permissions.length; ++i) _fund(permissions[i], values[i]);
        for (uint256 i; i < permissionContexts.length; ++i) _fundByDelegation(permissionContexts[i], tokens[i], amounts[i]);
        _checkAgent(_agents[agentId]);
        (uint256[] memory outflows,) = _run(agentId, calls);
        revert SimulationResult(outflows);
    }

    /// @notice Dry run of an agent op as if this wallet were first funded through the given spend permissions, for
    ///         the guardian to check a payment before any money moves. Always reverts; state is never kept.
    function simulateFunded(
        bytes32 agentId,
        Call[] calldata calls,
        ISpendPermissionManager.SpendPermission[] calldata permissions,
        uint160[] calldata values
    ) external nonReentrant {
        if (permissions.length != values.length) revert FundingNotAllowed();
        for (uint256 i; i < permissions.length; ++i) _fund(permissions[i], values[i]);
        _checkAgent(_agents[agentId]);
        (uint256[] memory outflows,) = _run(agentId, calls);
        revert SimulationResult(outflows);
    }

    // ================================================================== agents
    /// @notice Anyone may submit (relay, agent itself, anyone). Authority comes only from the signatures.
    function executeAsAgent(
        bytes32 agentId,
        Call[] calldata calls,
        uint256 deadline,
        bytes calldata agentSig,
        bytes calldata guardianSig
    ) external nonReentrant returns (uint256[] memory outflows) {
        Agent storage a = _agents[agentId];
        _checkAgent(a);
        if (block.timestamp > deadline) revert DeadlinePassed();

        bytes32 digest = opDigest(agentId, calls, a.nonce, deadline);
        if (digest.recover(agentSig) != a.sessionKey) revert BadAgentSignature();
        uint64 usedNonce = a.nonce;
        a.nonce = usedNonce + 1;

        bool needsCosign;
        (outflows, needsCosign) = _run(agentId, calls);

        bool cosigned;
        if (guardianSig.length != 0) {
            if (digest.recover(guardianSig) != guardian) revert BadGuardianSignature();
            cosigned = true;
        }
        if (needsCosign && !cosigned) _revertCosign(agentId, outflows);

        emit AgentExecuted(agentId, usedNonce, msg.sender, cosigned, outflows);
    }

    /// @notice Dry run used by the guardian. Always reverts; state is never kept.
    ///         Reverts with SimulationResult(outflows) on success, or the policy error that would fire.
    function simulate(bytes32 agentId, Call[] calldata calls) external nonReentrant {
        _checkAgent(_agents[agentId]);
        (uint256[] memory outflows,) = _run(agentId, calls);
        revert SimulationResult(outflows);
    }

    /// @notice An agent pre-approves ONE exact EIP-3009 transfer (an x402 payment). Not callable directly: it
    ///         is only ever a call inside an agent op (executeAsAgent), where it passes the allowlist (the agent
    ///         needs token.transfer), counts in full against the cap at once, and needs a co-signature above
    ///         the threshold, exactly like a transfer of the same amount.
    function authorizeTransfer(address, address, uint256, uint256, uint256, bytes32) external pure {
        revert AgentOnly();
    }

    /// @notice ERC-1271. The wallet "signs" only payments its agents approved through authorizeTransfer, and only
    ///         while that agent is still live: a pause, revoke, re-key, expiry or kill-all voids them all.
    ///         Anyone may ask (the token, or an x402 facilitator verifying first): an approved digest names one
    ///         token by its own address (see authorizationDigest), so it is never valid as a payment in another.
    function isValidSignature(bytes32 hash, bytes calldata) external view returns (bytes4) {
        Authorization storage x = _authorizations[hash];
        if (x.sessionKey == address(0)) return ERC1271_INVALID;
        Agent storage a = _agents[x.agentId];
        if (!a.exists || a.paused || a.epoch != epoch || x.epoch != epoch || a.sessionKey != x.sessionKey) return ERC1271_INVALID;
        if (block.timestamp > a.validUntil) return ERC1271_INVALID;
        return ERC1271_MAGIC;
    }

    // ================================================================== views
    /// @notice The EIP-3009 digest the token will ask isValidSignature about, for a payment from this wallet.
    ///         Its domain is built here, with the token's own address as the verifying contract, and must match
    ///         the domain the token reports: a token can't pass off a digest that would move a different token.
    function authorizationDigest(address token, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce)
        public
        view
        returns (bytes32)
    {
        IEIP3009Token t = IEIP3009Token(token);
        bytes32 domain = keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, keccak256(bytes(t.name())), keccak256(bytes(t.version())), block.chainid, token)
        );
        if (t.DOMAIN_SEPARATOR() != domain) revert TokenDomainMismatch(token);
        bytes32 structHash = keccak256(
            abi.encode(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, address(this), to, value, validAfter, validBefore, nonce)
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function opDigest(bytes32 agentId, Call[] calldata calls, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(OP_TYPEHASH, agentId, keccak256(abi.encode(calls)), nonce, deadline))
        );
    }

    function getAgent(bytes32 agentId) external view returns (Agent memory a, bool active) {
        a = _agents[agentId];
        active = a.exists && !a.paused && a.epoch == epoch && block.timestamp <= a.validUntil;
    }

    function getRules(bytes32 agentId) external view returns (CallRule[] memory) {
        return _rules[agentId];
    }

    function getLimits(bytes32 agentId) external view returns (SpendLimit[] memory) {
        return _limits[agentId];
    }

    function agentIds() external view returns (bytes32[] memory) {
        return _agentIds;
    }

    /// @return used amount used in the current window, max the cap, resetsAt when the window rolls
    function spent(bytes32 agentId, address token) external view returns (uint256 used, uint256 max, uint256 resetsAt) {
        uint256 li = _limitIndex(agentId, token);
        if (li == type(uint256).max) return (0, 0, 0);
        SpendLimit storage l = _limits[agentId][li];
        Window storage w = _windows[agentId][token];
        if (block.timestamp >= uint256(w.start) + l.period) return (0, l.maxPerPeriod, block.timestamp + l.period);
        return (w.used, l.maxPerPeriod, uint256(w.start) + l.period);
    }

    // ================================================================== internals
    function _checkAgent(Agent storage a) internal view {
        if (!a.exists) revert UnknownAgent();
        if (a.epoch != epoch) revert AgentKilled();
        if (a.paused) revert AgentIsPaused();
        if (block.timestamp > a.validUntil) revert PermissionExpired();
    }

    function _run(bytes32 agentId, Call[] calldata calls)
        internal
        returns (uint256[] memory outflows, bool needsCosign)
    {
        SpendLimit[] storage limits = _limits[agentId];
        uint256 n = limits.length;

        // 1. allowlist
        for (uint256 i; i < calls.length; ++i) {
            Call calldata c = calls[i];
            bytes4 sel = c.data.length >= 4 ? bytes4(c.data[:4]) : bytes4(0);
            if (c.target == address(this)) {
                // the one call an agent may make on its own wallet: pre-approving an x402 payment
                if (sel != this.authorizeTransfer.selector || c.value != 0) revert SelfCallForbidden();
                (address token,,, uint256 validAfter, uint256 validBefore,) =
                    abi.decode(c.data[4:], (address, address, uint256, uint256, uint256, bytes32));
                if (!_allowed[agentId][token][TRANSFER]) revert CallNotAllowed(token, TRANSFER);
                if (validBefore <= block.timestamp || validBefore > block.timestamp + MAX_AUTHORIZATION_TTL || validAfter >= validBefore) {
                    revert AuthorizationWindow();
                }
                continue;
            }
            if (!_allowed[agentId][c.target][sel]) revert CallNotAllowed(c.target, sel);
            // approve / increaseAllowance / setApprovalForAll may only name a contract the agent is
            // itself allowed to call: an allowance to an outside address could be spent later via
            // transferFrom, outside this wallet, where no cap would see it.
            if (sel == 0x095ea7b3 || sel == 0x39509351 || sel == 0xa22cb465) {
                if (c.data.length < 36) revert CallNotAllowed(c.target, sel);
                address spender = address(uint160(uint256(bytes32(c.data[4:36]))));
                if (spender == c.target || !_isRuleTarget(agentId, spender)) revert SpenderNotAllowed(c.target, spender);
            }
            if (c.value != 0 && _limitIndex(agentId, address(0)) == type(uint256).max) revert NativeValueNotAllowed();
        }

        // 2. snapshot balances of every capped asset
        uint256[] memory before = new uint256[](n);
        for (uint256 j; j < n; ++j) before[j] = _balance(limits[j].token);

        // 3. execute (an approved x402 payment moves nothing yet: it is counted as if it had)
        uint256[] memory reserved = new uint256[](n);
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target == address(this)) {
                (uint256 li, uint256 value) = _authorize(agentId, calls[i].data);
                reserved[li] += value;
                continue;
            }
            (bool ok, bytes memory ret) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }

        // 4. measure real outflow (plus approved payments), enforce caps
        outflows = new uint256[](n);
        for (uint256 j; j < n; ++j) {
            SpendLimit storage l = limits[j];
            uint256 afterBal = _balance(l.token);
            uint256 out = (before[j] > afterBal ? before[j] - afterBal : 0) + reserved[j];
            outflows[j] = out;
            if (out == 0) continue;

            Window storage w = _windows[agentId][l.token];
            if (block.timestamp >= uint256(w.start) + l.period) {
                w.start = uint64(block.timestamp);
                w.used = 0;
            }
            uint256 used = uint256(w.used) + out;
            if (used > l.maxPerPeriod) revert CapExceeded(l.token, used, l.maxPerPeriod);
            w.used = uint128(used);
            if (out > l.cosignAbove) needsCosign = true;
        }

        // 5. no leftover approvals: an agent may approve only what it spends in the same op
        CallRule[] storage rules = _rules[agentId];
        for (uint256 j; j < n; ++j) {
            address token = limits[j].token;
            if (token == address(0)) continue;
            for (uint256 r; r < rules.length; ++r) {
                address spender = rules[r].target;
                if (spender == token) continue;
                if (IERC20(token).allowance(address(this), spender) != 0) revert DanglingAllowance(token, spender);
            }
        }
    }

    /// @dev Records one approved EIP-3009 payment; returns the token's cap index and the amount to count.
    function _authorize(bytes32 agentId, bytes calldata data) internal returns (uint256 li, uint256 value) {
        (address token, address to, uint256 v, uint256 validAfter, uint256 validBefore, bytes32 nonce) =
            abi.decode(data[4:], (address, address, uint256, uint256, uint256, bytes32));
        li = _limitIndex(agentId, token); // a transfer rule exists only on a capped token (grant enforces it)
        value = v;
        bytes32 digest = authorizationDigest(token, to, v, validAfter, validBefore, nonce);
        Agent storage a = _agents[agentId];
        _authorizations[digest] = Authorization({agentId: agentId, sessionKey: a.sessionKey, epoch: a.epoch});
        emit TransferAuthorized(agentId, token, to, v, validBefore, nonce, digest);
    }

    function _fund(ISpendPermissionManager.SpendPermission calldata p, uint160 value) internal {
        // only the owner's named Base Account, only into this wallet, only in an ERC-20 (not the native-token marker)
        if (p.spender != address(this) || p.account == address(0) || fundingSource[p.token] != p.account || p.token.code.length == 0) {
            revert FundingNotAllowed();
        }
        uint256 before = IERC20(p.token).balanceOf(address(this));
        ISpendPermissionManager(SPEND_PERMISSION_MANAGER).spend(p, value);
        uint256 received = IERC20(p.token).balanceOf(address(this)) - before;
        if (received != value) revert FundingShort(received, value);
        emit Funded(p.token, p.account, value, msg.sender);
    }

    function _fundByDelegation(bytes calldata permissionContext, address token, uint256 value) internal {
        address source = fundingSource[token];
        // the delegation chain: its first link names this wallet as the delegate, its root is the owner's named account
        MMDelegation[] memory chain = abi.decode(permissionContext, (MMDelegation[]));
        if (
            chain.length == 0 || source == address(0) || token.code.length == 0 || chain[0].delegate != address(this)
                || chain[chain.length - 1].delegator != source
        ) revert FundingNotAllowed();
        bytes[] memory contexts = new bytes[](1);
        contexts[0] = permissionContext;
        bytes32[] memory modes = new bytes32[](1); // ERC-7579 single call, default exec type
        bytes[] memory executions = new bytes[](1);
        executions[0] = abi.encodePacked(token, uint256(0), abi.encodeCall(IERC20.transfer, (address(this), value)));
        uint256 before = IERC20(token).balanceOf(address(this));
        IDelegationManager(DELEGATION_MANAGER).redeemDelegations(contexts, modes, executions);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received != value) revert FundingShort(received, value);
        emit Funded(token, source, value, msg.sender);
    }

    function _revertCosign(bytes32 agentId, uint256[] memory outflows) internal view {
        SpendLimit[] storage limits = _limits[agentId];
        for (uint256 j; j < limits.length; ++j) {
            if (outflows[j] > limits[j].cosignAbove) {
                revert CosignRequired(limits[j].token, outflows[j], limits[j].cosignAbove);
            }
        }
    }

    function _clear(bytes32 agentId) internal {
        CallRule[] storage rules = _rules[agentId];
        for (uint256 i; i < rules.length; ++i) {
            delete _allowed[agentId][rules[i].target][rules[i].selector];
        }
        delete _rules[agentId];
        SpendLimit[] storage limits = _limits[agentId];
        for (uint256 i; i < limits.length; ++i) {
            delete _windows[agentId][limits[i].token];
        }
        delete _limits[agentId];
    }

    function _isRuleTarget(bytes32 agentId, address who) internal view returns (bool) {
        CallRule[] storage rules = _rules[agentId];
        for (uint256 r; r < rules.length; ++r) if (rules[r].target == who) return true;
        return false;
    }

    function _limitIndex(bytes32 agentId, address token) internal view returns (uint256) {
        SpendLimit[] storage limits = _limits[agentId];
        for (uint256 i; i < limits.length; ++i) {
            if (limits[i].token == token) return i;
        }
        return type(uint256).max;
    }

    function _balance(address token) internal view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
    }
}
