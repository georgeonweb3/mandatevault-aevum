// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// contracts/src/MandateVault.sol

/// @title MandateVault
/// @notice Capped agent payments on QDay Aevum (chain 44005) in tUSD8.
/// @dev The agent proposes payments; this contract owns every safety
///      decision deterministically: per-transaction cap, daily cap,
///      payee allowlist, session expiry, instant revocation. A refused
///      payment moves nothing and emits `Blocked` with a
///      machine-readable reason, so every denied attempt is on the
///      permanent record as a successful transaction.
///
///      Two agent paths settle through the same mandate check:
///      1. `pay` — the session key calls directly (pays its own gas).
///      2. `payWithSessionSignature` — the session key signs an
///         EIP-712 payment intent off-chain and any relayer submits
///         it, so the agent needs no tQDAY and holds no tUSD8. The
///         signature covers owner, payee, invoice id, amount and a
///         single-use nonce bound to (owner, invoiceId), so a relayer
///         cannot alter or replay it into a different payment.
///
///      The owner funds the vault three ways: `fund` (approve +
///      transferFrom), `fundWithPermit` (tUSD8 EIP-2612), and
///      `fundWithAuthorization` (tUSD8 EIP-3009 receiveWithAuthorization,
///      relayer-submitted).
///
///      Aevum notes: compile with evm_version = "shanghai"; send legacy
///      (type 0) transactions; tUSD8 is USDC-style (EIP-2612 permit,
///      EIP-3009, EIP-712 domain name "tUSD8", version "2").

interface ITUSD8 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

interface IPayeeRegistry {
    function isApproved(address owner, address payee) external view returns (bool);
    function resolve(address owner, bytes32 nameHash) external view returns (address);
}

contract MandateVault {
    // ------------------------------------------------------------------
    // Types
    // ------------------------------------------------------------------

    enum BlockReason {
        NONE,
        NO_MANDATE,
        REVOKED,
        EXPIRED,
        PER_TX_CAP,
        DAILY_CAP,
        PAYEE_NOT_APPROVED,
        INSUFFICIENT_BALANCE,
        REPLAY,
        ZERO_AMOUNT,
        BAD_SIGNATURE,
        SIGNATURE_EXPIRED
    }

    struct Mandate {
        uint128 perTxCap; // max tUSD8 base units per payment
        uint128 dailyCap; // max tUSD8 base units per UTC day
        uint64 expiresAt; // unix seconds; 0 = no mandate
        bool revoked;
        uint128 spentToday; // reset when dayIndex rolls over
        uint64 dayIndex; // block.timestamp / 1 days at last spend
    }

    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------

    ITUSD8 public immutable token;
    IPayeeRegistry public immutable registry;

    /// @notice owner => session key => mandate
    mapping(address => mapping(address => Mandate)) public mandates;

    /// @notice owner => vault balance in tUSD8 base units
    mapping(address => uint256) public balances;

    /// @notice owner => invoice id => paid amount (0 = unpaid)
    mapping(address => mapping(bytes32 => uint256)) public paidInvoices;

    /// @notice Single-use payment nonces. The only nonce accepted for
    ///         (owner, invoiceId) is authorizationNonce(owner, invoiceId),
    ///         so one invoice can settle at most once and a signature
    ///         cannot be replayed into a different payment.
    mapping(bytes32 => bool) public usedNonces;

    // EIP-712 for session-key payment intents.
    bytes32 public constant SESSION_PAYMENT_TYPEHASH = keccak256(
        "SessionPayment(address owner,address sessionKey,address payee,bytes32 invoiceId,uint256 amount,bytes32 nonce,uint256 validBefore)"
    );
    bytes32 private immutable _domainSeparator;
    uint256 private immutable _domainChainId;

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event Funded(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event MandateIssued(
        address indexed owner,
        address indexed sessionKey,
        uint128 perTxCap,
        uint128 dailyCap,
        uint64 expiresAt
    );
    event MandateRevoked(address indexed owner, address indexed sessionKey);
    event Paid(
        address indexed owner,
        address indexed sessionKey,
        address indexed payee,
        bytes32 invoiceId,
        uint256 amount
    );
    event Blocked(
        address indexed owner,
        address indexed sessionKey,
        address indexed payee,
        bytes32 invoiceId,
        uint256 amount,
        BlockReason reason
    );

    // ------------------------------------------------------------------
    // Errors (owner-path only; agent-path refusals emit Blocked instead
    // of reverting, so the refusal itself is a successful transaction)
    // ------------------------------------------------------------------

    error ZeroAmount();
    error ZeroAddress();
    error InvalidMandate();
    error InsufficientVaultBalance();
    error TransferFailed();

    constructor(address _token, address _registry) {
        if (_token == address(0) || _registry == address(0)) revert ZeroAddress();
        token = ITUSD8(_token);
        registry = IPayeeRegistry(_registry);
        _domainChainId = block.chainid;
        _domainSeparator = _buildDomainSeparator();
    }

    // ------------------------------------------------------------------
    // Owner path: fund, withdraw, issue, revoke
    // ------------------------------------------------------------------

    function fund(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        balances[msg.sender] += amount;
        emit Funded(msg.sender, amount);
    }

    /// @notice Fund with a tUSD8 EIP-2612 permit signature: one
    ///         signature, no separate approve transaction.
    function fundWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        if (amount == 0) revert ZeroAmount();
        token.permit(msg.sender, address(this), amount, deadline, v, r, s);
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        balances[msg.sender] += amount;
        emit Funded(msg.sender, amount);
    }

    /// @notice Fund with a tUSD8 EIP-3009 authorization signed by the
    ///         owner. Anyone (a relayer) may submit it; the token
    ///         enforces the signature and single-use nonce, and funds
    ///         can only land in this vault.
    function fundWithAuthorization(
        address owner,
        uint256 amount,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (amount == 0) revert ZeroAmount();
        token.receiveWithAuthorization(owner, address(this), amount, validAfter, validBefore, nonce, v, r, s);
        balances[owner] += amount;
        emit Funded(owner, amount);
    }

    function withdraw(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (balances[msg.sender] < amount) revert InsufficientVaultBalance();
        balances[msg.sender] -= amount;
        if (!token.transfer(msg.sender, amount)) revert TransferFailed();
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Issue (or replace) a session mandate. Only the owner
    ///         calls this; mandates never widen without the owner.
    ///         Replacing a mandate resets its daily spend counter.
    function issueMandate(address sessionKey, uint128 perTxCap, uint128 dailyCap, uint64 expiresAt) external {
        if (sessionKey == address(0)) revert ZeroAddress();
        if (perTxCap == 0 || dailyCap == 0 || expiresAt <= block.timestamp) revert InvalidMandate();
        mandates[msg.sender][sessionKey] = Mandate({
            perTxCap: perTxCap,
            dailyCap: dailyCap,
            expiresAt: expiresAt,
            revoked: false,
            spentToday: 0,
            dayIndex: uint64(block.timestamp / 1 days)
        });
        emit MandateIssued(msg.sender, sessionKey, perTxCap, dailyCap, expiresAt);
    }

    function revokeMandate(address sessionKey) external {
        mandates[msg.sender][sessionKey].revoked = true;
        emit MandateRevoked(msg.sender, sessionKey);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice The single-use nonce bound to (owner, invoiceId). The
    ///         session key signs this nonce inside its EIP-712 intent.
    function authorizationNonce(address owner, bytes32 invoiceId) public pure returns (bytes32) {
        return keccak256(abi.encode(owner, invoiceId));
    }

    /// @notice Deterministic mandate check. This function owns the
    ///         safety decision; the model only proposes.
    function checkMandate(address owner, address sessionKey, address payee, uint256 amount)
        public
        view
        returns (BlockReason)
    {
        if (amount == 0) return BlockReason.ZERO_AMOUNT;
        Mandate storage m = mandates[owner][sessionKey];
        if (m.expiresAt == 0) return BlockReason.NO_MANDATE;
        if (m.revoked) return BlockReason.REVOKED;
        if (block.timestamp > m.expiresAt) return BlockReason.EXPIRED;
        if (amount > m.perTxCap) return BlockReason.PER_TX_CAP;
        uint256 spent = (uint64(block.timestamp / 1 days) == m.dayIndex) ? m.spentToday : 0;
        if (spent + amount > m.dailyCap) return BlockReason.DAILY_CAP;
        if (!registry.isApproved(owner, payee)) return BlockReason.PAYEE_NOT_APPROVED;
        if (balances[owner] < amount) return BlockReason.INSUFFICIENT_BALANCE;
        return BlockReason.NONE;
    }

    /// @notice Effective mandate state for consoles and batch reads:
    ///         spentToday already accounts for the UTC day rollover.
    function mandateOf(address owner, address sessionKey)
        external
        view
        returns (
            uint128 perTxCap,
            uint128 dailyCap,
            uint64 expiresAt,
            bool revoked,
            uint128 spentToday,
            uint256 remainingToday
        )
    {
        Mandate storage m = mandates[owner][sessionKey];
        uint128 spent = (uint64(block.timestamp / 1 days) == m.dayIndex) ? m.spentToday : 0;
        uint256 remaining = m.dailyCap > spent ? m.dailyCap - spent : 0;
        return (m.perTxCap, m.dailyCap, m.expiresAt, m.revoked, spent, remaining);
    }

    function domainSeparator() public view returns (bytes32) {
        return block.chainid == _domainChainId ? _domainSeparator : _buildDomainSeparator();
    }

    /// @notice The EIP-712 digest a session key signs to authorize a
    ///         payment. Exposed so clients and tests sign exactly what
    ///         the vault verifies.
    function sessionPaymentDigest(
        address owner,
        address sessionKey,
        address payee,
        bytes32 invoiceId,
        uint256 amount,
        uint256 validBefore
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                SESSION_PAYMENT_TYPEHASH,
                owner,
                sessionKey,
                payee,
                invoiceId,
                amount,
                authorizationNonce(owner, invoiceId),
                validBefore
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    // ------------------------------------------------------------------
    // Agent path: propose a payment. Never reverts on a mandate
    // refusal; emits Blocked and returns false so the refusal is on
    // the record.
    // ------------------------------------------------------------------

    /// @notice Settle a payment with the session key calling directly.
    function pay(address owner, address payee, bytes32 invoiceId, uint256 amount) external returns (bool) {
        return _settle(owner, msg.sender, payee, invoiceId, amount);
    }

    /// @notice Gasless settlement: a relayer submits the session key's
    ///         EIP-712 payment intent. The agent holds no tQDAY and no
    ///         tUSD8; funds move only from the owner's vault balance
    ///         and only inside the mandate. A signature that does not
    ///         recover to `sessionKey`, or one past `validBefore`,
    ///         is refused on the record like any mandate refusal.
    function payWithSessionSignature(
        address owner,
        address sessionKey,
        address payee,
        bytes32 invoiceId,
        uint256 amount,
        uint256 validBefore,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external returns (bool) {
        if (block.timestamp > validBefore) {
            emit Blocked(owner, sessionKey, payee, invoiceId, amount, BlockReason.SIGNATURE_EXPIRED);
            return false;
        }
        bytes32 digest = sessionPaymentDigest(owner, sessionKey, payee, invoiceId, amount, validBefore);
        if (_recover(digest, v, r, s) != sessionKey) {
            emit Blocked(owner, sessionKey, payee, invoiceId, amount, BlockReason.BAD_SIGNATURE);
            return false;
        }
        return _settle(owner, sessionKey, payee, invoiceId, amount);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _settle(address owner, address sessionKey, address payee, bytes32 invoiceId, uint256 amount)
        internal
        returns (bool)
    {
        bytes32 nonce = authorizationNonce(owner, invoiceId);
        if (usedNonces[nonce] || paidInvoices[owner][invoiceId] != 0) {
            emit Blocked(owner, sessionKey, payee, invoiceId, amount, BlockReason.REPLAY);
            return false;
        }
        BlockReason reason = checkMandate(owner, sessionKey, payee, amount);
        if (reason != BlockReason.NONE) {
            emit Blocked(owner, sessionKey, payee, invoiceId, amount, reason);
            return false;
        }
        Mandate storage m = mandates[owner][sessionKey];
        uint64 today = uint64(block.timestamp / 1 days);
        if (today != m.dayIndex) {
            m.dayIndex = today;
            m.spentToday = 0;
        }
        // amount <= perTxCap (uint128) is guaranteed by checkMandate.
        m.spentToday += uint128(amount);
        balances[owner] -= amount;
        paidInvoices[owner][invoiceId] = amount;
        usedNonces[nonce] = true;
        if (!token.transfer(payee, amount)) revert TransferFailed();
        emit Paid(owner, sessionKey, payee, invoiceId, amount);
        return true;
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MandateVault"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// @dev ecrecover with signature-malleability rejection. Returns
    ///      address(0) for malformed signatures.
    function _recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) private pure returns (address) {
        if (v != 27 && v != 28) return address(0);
        // secp256k1n / 2
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }
}

