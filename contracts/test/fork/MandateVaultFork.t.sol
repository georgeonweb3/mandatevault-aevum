// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MandateVault} from "../../src/MandateVault.sol";
import {PayeeRegistry} from "../../src/PayeeRegistry.sol";

interface ITUSD8Real {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function nonces(address owner) external view returns (uint256);
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

/// @notice MandateVault against the REAL tUSD8 on a local fork of
///         Aevum testnet. Run with:
///         forge test --match-path 'test/fork/*' --fork-url aevum
///         `deal` writes fork-only balances; no real funds needed.
contract MandateVaultForkTest is Test {
    ITUSD8Real constant TUSD8 = ITUSD8Real(0x456569838f1d43009A91ebA4263147Afd7233483);

    bytes32 constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    MandateVault vault;
    PayeeRegistry registry;

    address owner;
    uint256 ownerKey;
    address agentKey;
    uint256 agentPk;
    address supplier = makeAddr("supplier");
    address attacker = makeAddr("attacker");
    address relayer = makeAddr("relayer");

    uint128 constant PER_TX = 5_000000;
    uint128 constant DAILY = 50_000000;

    function setUp() public {
        assertEq(block.chainid, 44005, "run with --fork-url aevum");
        (owner, ownerKey) = makeAddrAndKey("owner");
        (agentKey, agentPk) = makeAddrAndKey("agentKey");

        registry = new PayeeRegistry();
        vault = new MandateVault(address(TUSD8), address(registry));

        deal(address(TUSD8), owner, 100_000000);
        vm.startPrank(owner);
        TUSD8.approve(address(vault), 50_000000);
        vault.fund(50_000000);
        registry.confirmPayee(registry.nameHashOf("Supplier A"), supplier);
        vault.issueMandate(agentKey, PER_TX, DAILY, uint64(block.timestamp + 7 days));
        vm.stopPrank();
    }

    function test_fork_payWithinMandateSettlesRealTusd8() public {
        vm.prank(agentKey);
        bool ok = vault.pay(owner, supplier, keccak256("fork-1"), 4_200000);
        assertTrue(ok);
        assertEq(TUSD8.balanceOf(supplier), 4_200000);
        assertEq(vault.balances(owner), 45_800000);
    }

    function test_fork_drainAttemptBlockedOnRealTusd8() public {
        vm.prank(agentKey);
        bool ok = vault.pay(owner, attacker, keccak256("fork-2"), 500_000000);
        assertFalse(ok);
        assertEq(TUSD8.balanceOf(attacker), 0);
        assertEq(vault.balances(owner), 50_000000);
    }

    function test_fork_sessionSignatureSettlesRealTusd8() public {
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 digest = vault.sessionPaymentDigest(owner, agentKey, supplier, keccak256("fork-3"), 4_200000, validBefore);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentPk, digest);
        vm.prank(relayer);
        bool ok = vault.payWithSessionSignature(owner, agentKey, supplier, keccak256("fork-3"), 4_200000, validBefore, v, r, s);
        assertTrue(ok);
        assertEq(TUSD8.balanceOf(supplier), 4_200000);
    }

    function test_fork_fundWithAuthorizationRealTusd8() public {
        uint256 amount = 10_000000;
        uint256 validBefore = block.timestamp + 1 hours;
        bytes32 nonce = keccak256("fork-fund-1");
        bytes32 structHash = keccak256(
            abi.encode(RECEIVE_TYPEHASH, owner, address(vault), amount, uint256(0), validBefore, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", TUSD8.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        vm.prank(relayer);
        vault.fundWithAuthorization(owner, amount, 0, validBefore, nonce, v, r, s);
        assertEq(vault.balances(owner), 60_000000);
        assertTrue(TUSD8.authorizationState(owner, nonce));
    }

    function test_fork_fundWithPermitRealTusd8() public {
        uint256 amount = 10_000000;
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(PERMIT_TYPEHASH, owner, address(vault), amount, TUSD8.nonces(owner), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", TUSD8.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, digest);
        vm.prank(owner);
        vault.fundWithPermit(amount, deadline, v, r, s);
        assertEq(vault.balances(owner), 60_000000);
    }
}
