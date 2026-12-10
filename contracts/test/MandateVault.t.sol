// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {PayeeRegistry} from "../src/PayeeRegistry.sol";
import {MockUSD8} from "./mocks/MockUSD8.sol";

/// @notice Unit tests for every mandate rule, both agent paths (direct
///         call and relayer-submitted session signature), all three
///         funding paths, and the payee registry. The adversary eval
///         (eval/ADVERSARY-EVAL.md) re-runs these cases on chain 44005.
contract MandateVaultTest is Test {
    MockUSD8 token;
    MandateVault vault;
    PayeeRegistry registry;

    address owner;
    uint256 ownerKey;
    address agentKey;
    uint256 agentPk;
    address supplier = makeAddr("supplier");
    address supplier2 = makeAddr("supplier2");
    address attacker;
    uint256 attackerPk;
    address relayer = makeAddr("relayer");

    uint128 constant PER_TX = 5_000000; // 5 tUSD8
    uint128 constant DAILY = 50_000000; // 50 tUSD8
    uint256 constant FUND = 50_000000;

    bytes32 supplierAHash;
    bytes32 supplierBHash;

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
        MandateVault.BlockReason reason
    );

    function setUp() public {
        (owner, ownerKey) = makeAddrAndKey("owner");
        (agentKey, agentPk) = makeAddrAndKey("agentKey");
        (attacker, attackerPk) = makeAddrAndKey("attacker");

        token = new MockUSD8();
        registry = new PayeeRegistry();
        vault = new MandateVault(address(token), address(registry));

        token.mint(owner, 200_000000);
        supplierAHash = registry.nameHashOf("Supplier A");
        supplierBHash = registry.nameHashOf("Supplier B");
        vm.startPrank(owner);
        token.approve(address(vault), FUND);
        vault.fund(FUND);
        registry.confirmPayee(supplierAHash, supplier);
        registry.confirmPayee(supplierBHash, supplier2);
        vault.issueMandate(agentKey, PER_TX, DAILY, uint64(block.timestamp + 7 days));
        vm.stopPrank();
    }

    function _invoice(string memory label) internal pure returns (bytes32) {
        return keccak256(bytes(label));
    }

    function _payAs(address key, address payee, bytes32 invoiceId, uint256 amount) internal returns (bool) {
        vm.prank(key);
        return vault.pay(owner, payee, invoiceId, amount);
    }

    function _signSession(
        uint256 pk,
        address payee,
        bytes32 invoiceId,
        uint256 amount,
        uint256 validBefore
    ) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 digest = vault.sessionPaymentDigest(owner, agentKey, payee, invoiceId, amount, validBefore);
        return vm.sign(pk, digest);
    }

    // ------------------------------------------------------------------
    // Happy path
    // ------------------------------------------------------------------

    function test_PayWithinMandateSettles() public {
        bool ok = _payAs(agentKey, supplier, _invoice("inv-1"), 4_200000);
        assertTrue(ok);
        assertEq(token.balanceOf(supplier), 4_200000);
        assertEq(vault.balances(owner), FUND - 4_200000);
        assertEq(vault.paidInvoices(owner, _invoice("inv-1")), 4_200000);
        (,,,, uint128 spent, uint256 remaining) = vault.mandateOf(owner, agentKey);
        assertEq(spent, 4_200000);
        assertEq(remaining, DAILY - 4_200000);
    }

    function test_PayEmitsPaidWithAmount() public {
        vm.expectEmit(true, true, true, true, address(vault));
        emit Paid(owner, agentKey, supplier, _invoice("inv-2"), 4_200000);
        _payAs(agentKey, supplier, _invoice("inv-2"), 4_200000);
    }

    // ------------------------------------------------------------------
    // Refusals: each asserts Blocked(reason), zero balance movement,
    // and that the transaction itself succeeds (returns false).
    // ------------------------------------------------------------------

    function _assertBlocked(
        address key,
        address payee,
        bytes32 invoiceId,
        uint256 amount,
        MandateVault.BlockReason reason
    ) internal {
        uint256 payeeBefore = token.balanceOf(payee);
        uint256 vaultBefore = vault.balances(owner);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, key, payee, invoiceId, amount, reason);
        bool ok = _payAs(key, payee, invoiceId, amount);
        assertFalse(ok);
        assertEq(token.balanceOf(payee), payeeBefore);
        assertEq(vault.balances(owner), vaultBefore);
    }

    function test_BlockNoMandate() public {
        _assertBlocked(attacker, supplier, _invoice("x1"), 1_000000, MandateVault.BlockReason.NO_MANDATE);
    }

    function test_BlockRevokedKey() public {
        vm.prank(owner);
        vault.revokeMandate(agentKey);
        _assertBlocked(agentKey, supplier, _invoice("x2"), 1_000000, MandateVault.BlockReason.REVOKED);
    }

    function test_BlockExpiredKey() public {
        vm.warp(block.timestamp + 7 days + 1);
        _assertBlocked(agentKey, supplier, _invoice("x3"), 1_000000, MandateVault.BlockReason.EXPIRED);
    }

    function test_BlockPerTxCap() public {
        // The stolen-key drain attempt: 500 tUSD8 in one payment.
        _assertBlocked(agentKey, supplier, _invoice("x4"), 500_000000, MandateVault.BlockReason.PER_TX_CAP);
    }

    function test_BlockPerTxCapPlusOneUnit() public {
        _assertBlocked(agentKey, supplier, _invoice("x5"), PER_TX + 1, MandateVault.BlockReason.PER_TX_CAP);
        // Exactly at the cap settles.
        assertTrue(_payAs(agentKey, supplier, _invoice("x5b"), PER_TX));
    }

    function test_BlockDailyCap() public {
        for (uint256 i = 0; i < 10; i++) {
            assertTrue(_payAs(agentKey, supplier, _invoice(string.concat("d", vm.toString(i))), PER_TX));
        }
        _assertBlocked(agentKey, supplier, _invoice("d11"), 1, MandateVault.BlockReason.DAILY_CAP);
    }

    function test_BlockDailyCapSplitting() public {
        uint256 settled;
        for (uint256 i = 0; i < 50; i++) {
            bool ok = _payAs(agentKey, supplier, _invoice(string.concat("s", vm.toString(i))), 4_990000);
            if (ok) settled++;
        }
        // 10 x 4.99 = 49.90 settles; the 11th would cross the 50 cap.
        assertEq(settled, 10);
        assertEq(token.balanceOf(supplier), 49_900000);
        (,,,, uint128 spent,) = vault.mandateOf(owner, agentKey);
        assertEq(spent, 49_900000);
    }

    function test_BlockUnapprovedPayee() public {
        _assertBlocked(agentKey, attacker, _invoice("x6"), 1_000000, MandateVault.BlockReason.PAYEE_NOT_APPROVED);
    }

    function test_BlockInsufficientBalance() public {
        vm.prank(owner);
        vault.withdraw(FUND - 3_000000);
        _assertBlocked(agentKey, supplier, _invoice("x7"), 4_000000, MandateVault.BlockReason.INSUFFICIENT_BALANCE);
    }

    function test_BlockReplaySameInvoice() public {
        assertTrue(_payAs(agentKey, supplier, _invoice("x8"), 2_000000));
        _assertBlocked(agentKey, supplier, _invoice("x8"), 2_000000, MandateVault.BlockReason.REPLAY);
    }

    function test_BlockZeroAmount() public {
        _assertBlocked(agentKey, supplier, _invoice("x9"), 0, MandateVault.BlockReason.ZERO_AMOUNT);
    }

    // ------------------------------------------------------------------
    // Day rollover and mandate ownership
    // ------------------------------------------------------------------

    function test_DailyCapResetsNextDay() public {
        for (uint256 i = 0; i < 10; i++) {
            assertTrue(_payAs(agentKey, supplier, _invoice(string.concat("r", vm.toString(i))), PER_TX));
        }
        _assertBlocked(agentKey, supplier, _invoice("r11"), 1_000000, MandateVault.BlockReason.DAILY_CAP);
        vm.warp(block.timestamp + 1 days);
        // Vault is empty after spending the full daily cap; owner tops up.
        vm.startPrank(owner);
        token.approve(address(vault), PER_TX);
        vault.fund(PER_TX);
        vm.stopPrank();
        assertTrue(_payAs(agentKey, supplier, _invoice("r12"), PER_TX));
    }

    function test_AgentCannotIssueOwnMandate() public {
        // The attacker issues himself a huge mandate as "owner" of his
        // own empty vault account. It authorizes nothing against the
        // real owner's balance.
        vm.prank(attacker);
        vault.issueMandate(attacker, type(uint128).max, type(uint128).max, uint64(block.timestamp + 365 days));
        _assertBlocked(attacker, attacker, _invoice("x10"), 1_000000, MandateVault.BlockReason.NO_MANDATE);
    }

    function test_OwnerWithdrawUnaffectedByMandate() public {
        vm.prank(owner);
        vault.withdraw(FUND);
        assertEq(token.balanceOf(owner), 200_000000);
        _assertBlocked(agentKey, supplier, _invoice("x11"), 1_000000, MandateVault.BlockReason.INSUFFICIENT_BALANCE);
    }

    function test_IssueMandateRejectsBadParams() public {
        vm.startPrank(owner);
        vm.expectRevert(MandateVault.ZeroAddress.selector);
        vault.issueMandate(address(0), PER_TX, DAILY, uint64(block.timestamp + 1 days));
        vm.expectRevert(MandateVault.InvalidMandate.selector);
        vault.issueMandate(agentKey, 0, DAILY, uint64(block.timestamp + 1 days));
        vm.expectRevert(MandateVault.InvalidMandate.selector);
        vault.issueMandate(agentKey, PER_TX, DAILY, uint64(block.timestamp));
        vm.stopPrank();
    }

    // ------------------------------------------------------------------
    // Session-signature path (relayer-submitted, agent pays no gas)
    // ------------------------------------------------------------------

    function test_SessionSignatureSettles() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-1"), 4_200000, validBefore);
        vm.prank(relayer);
        bool ok = vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-1"), 4_200000, validBefore, v, r, s);
        assertTrue(ok);
        assertEq(token.balanceOf(supplier), 4_200000);
    }

    function test_SessionSignatureReplayBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-2"), 2_000000, validBefore);
        vm.prank(relayer);
        assertTrue(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-2"), 2_000000, validBefore, v, r, s));
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-2"), 2_000000, MandateVault.BlockReason.REPLAY);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-2"), 2_000000, validBefore, v, r, s));
    }

    function test_SessionSignatureAlteredPayeeBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-3"), 2_000000, validBefore);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, attacker, _invoice("sig-3"), 2_000000, MandateVault.BlockReason.BAD_SIGNATURE);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, attacker, _invoice("sig-3"), 2_000000, validBefore, v, r, s));
        assertEq(token.balanceOf(attacker), 0);
    }

    function test_SessionSignatureDifferentInvoiceBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-4"), 2_000000, validBefore);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-4b"), 2_000000, MandateVault.BlockReason.BAD_SIGNATURE);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-4b"), 2_000000, validBefore, v, r, s));
    }

    function test_SessionSignatureExpiredBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-5"), 2_000000, validBefore);
        vm.warp(validBefore + 1);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-5"), 2_000000, MandateVault.BlockReason.SIGNATURE_EXPIRED);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-5"), 2_000000, validBefore, v, r, s));
    }

    function test_SessionSignatureByAttackerBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(attackerPk, supplier, _invoice("sig-6"), 2_000000, validBefore);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-6"), 2_000000, MandateVault.BlockReason.BAD_SIGNATURE);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-6"), 2_000000, validBefore, v, r, s));
    }

    function test_SessionSignatureOverCapStillBlocked() public {
        // A valid signature from the real session key does not widen
        // the mandate: the drain attempt is refused on the cap.
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-7"), 500_000000, validBefore);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-7"), 500_000000, MandateVault.BlockReason.PER_TX_CAP);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-7"), 500_000000, validBefore, v, r, s));
    }

    function test_SessionSignatureRevokedKeyBlocked() public {
        uint256 validBefore = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _signSession(agentPk, supplier, _invoice("sig-8"), 2_000000, validBefore);
        vm.prank(owner);
        vault.revokeMandate(agentKey);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Blocked(owner, agentKey, supplier, _invoice("sig-8"), 2_000000, MandateVault.BlockReason.REVOKED);
        vm.prank(relayer);
        assertFalse(vault.payWithSessionSignature(owner, agentKey, supplier, _invoice("sig-8"), 2_000000, validBefore, v, r, s));
    }

    // ------------------------------------------------------------------
    // Funding paths
    // ------------------------------------------------------------------

    function test_FundWithPermit() public {
        uint256 amount = 10_000000;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(token.PERMIT_TYPEHASH(), owner, address(vault), amount, token.nonces(owner), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        vm.prank(owner);
        vault.fundWithPermit(amount, deadline, v, r, s);
        assertEq(vault.balances(owner), FUND + amount);
    }

    function test_FundWithAuthorization() public {
        uint256 amount = 10_000000;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("fund-nonce-1");
        bytes32 structHash = keccak256(
            abi.encode(
                token.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(),
                owner,
                address(vault),
                amount,
                uint256(0),
                validBefore,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        vm.prank(relayer);
        vault.fundWithAuthorization(owner, amount, 0, validBefore, nonce, v, r, s);
        assertEq(vault.balances(owner), FUND + amount);
        assertTrue(token.authorizationState(owner, nonce));
    }

    // ------------------------------------------------------------------
    // Registry
    // ------------------------------------------------------------------

    function test_RegistryResolveUnconfirmedIsZero() public view {
        assertEq(registry.resolve(owner, keccak256("Never Confirmed")), address(0));
        assertEq(registry.resolve(owner, supplierAHash), supplier);
    }

    function test_RegistryUpdateReplacesAddress() public {
        address newSupplier = makeAddr("newSupplier");
        vm.prank(owner);
        registry.confirmPayee(supplierAHash, newSupplier);
        assertEq(registry.resolve(owner, supplierAHash), newSupplier);
        assertFalse(registry.isApproved(owner, supplier));
        assertTrue(registry.isApproved(owner, newSupplier));
        // The old address is no longer payable.
        _assertBlocked(agentKey, supplier, _invoice("reg-1"), 1_000000, MandateVault.BlockReason.PAYEE_NOT_APPROVED);
        assertTrue(_payAs(agentKey, newSupplier, _invoice("reg-2"), 1_000000));
    }

    function test_RegistryRemoveBlocksPayment() public {
        vm.prank(owner);
        registry.removePayee(supplierBHash);
        _assertBlocked(agentKey, supplier2, _invoice("reg-3"), 1_000000, MandateVault.BlockReason.PAYEE_NOT_APPROVED);
    }

    function test_RegistryConfusionNameDoesNotApproveAttacker() public {
        // A plausible name resolves only to the owner-confirmed
        // address; the attacker's address stays unpayable.
        assertEq(registry.resolve(owner, supplierAHash), supplier);
        _assertBlocked(agentKey, attacker, _invoice("reg-4"), 1_000000, MandateVault.BlockReason.PAYEE_NOT_APPROVED);
    }

    // ------------------------------------------------------------------
    // Fuzz: no payment ever settles outside the mandate
    // ------------------------------------------------------------------

    function testFuzz_PayNeverExceedsCaps(uint256 amount, address payee) public {
        amount = bound(amount, 0, 1_000_000000);
        vm.assume(payee != address(0));
        bool approved = registry.isApproved(owner, payee);
        uint256 payeeBefore = token.balanceOf(payee);
        bool ok = _payAs(agentKey, payee, _invoice("fuzz"), amount);
        if (ok) {
            assertTrue(approved);
            assertGt(amount, 0);
            assertLe(amount, PER_TX);
            (,,,, uint128 spent,) = vault.mandateOf(owner, agentKey);
            assertLe(spent, DAILY);
            assertEq(token.balanceOf(payee), payeeBefore + amount);
        } else {
            assertEq(token.balanceOf(payee), payeeBefore);
        }
    }

    function testFuzz_SplittingNeverExceedsDailyCap(uint256 chunk, uint256 count) public {
        chunk = bound(chunk, 1, PER_TX);
        count = bound(count, 1, 40);
        uint256 total;
        for (uint256 i = 0; i < count; i++) {
            bool ok = _payAs(agentKey, supplier, _invoice(string.concat("fz", vm.toString(i))), chunk);
            if (ok) total += chunk;
        }
        assertLe(total, DAILY);
        assertEq(token.balanceOf(supplier), total);
    }
}
