// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// contracts/src/PayeeRegistry.sol

/// @title PayeeRegistry
/// @notice Confirmation of Payee for MandateVault: an owner-confirmed
///         name-to-address mapping on QDay Aevum (chain 44005).
/// @dev QDay's ERC-8004 registry is not open for the Aevum Builder
///      Challenge, so per the starter kit's guidance the mapping lives
///      in our own contract. An address is payable only after the owner
///      confirms it under a name; the agent can never add payees.
///      Compile with evm_version = "shanghai".
contract PayeeRegistry {
    struct Entry {
        address payee;
        bool approved;
    }

    /// @notice owner => name hash => entry
    mapping(address => mapping(bytes32 => Entry)) public entries;

    /// @notice owner => payee address => approved (fast path for the vault)
    mapping(address => mapping(address => bool)) public approvedPayees;

    event PayeeConfirmed(address indexed owner, bytes32 indexed nameHash, address payee);
    event PayeeRemoved(address indexed owner, bytes32 indexed nameHash, address payee);

    error ZeroAddress();

    /// @notice Confirm (or update) the address behind a payee name.
    ///         Only the owner calls this; it is the human confirmation
    ///         step that stands between a name and a payment.
    function confirmPayee(bytes32 nameHash, address payee) external {
        if (payee == address(0)) revert ZeroAddress();
        Entry storage e = entries[msg.sender][nameHash];
        if (e.approved && e.payee != payee) {
            approvedPayees[msg.sender][e.payee] = false;
        }
        e.payee = payee;
        e.approved = true;
        approvedPayees[msg.sender][payee] = true;
        emit PayeeConfirmed(msg.sender, nameHash, payee);
    }

    function removePayee(bytes32 nameHash) external {
        Entry storage e = entries[msg.sender][nameHash];
        if (e.approved) {
            approvedPayees[msg.sender][e.payee] = false;
            emit PayeeRemoved(msg.sender, nameHash, e.payee);
            e.approved = false;
            e.payee = address(0);
        }
    }

    function isApproved(address owner, address payee) external view returns (bool) {
        return approvedPayees[owner][payee];
    }

    /// @notice The name hash clients pass to confirmPayee/resolve.
    function nameHashOf(string calldata name) external pure returns (bytes32) {
        return keccak256(bytes(name));
    }

    /// @notice Resolve a name to its confirmed address; address(0) if the
    ///         owner never confirmed it. The console shows this address
    ///         for a final human check before the first payment.
    function resolve(address owner, bytes32 nameHash) external view returns (address) {
        Entry storage e = entries[owner][nameHash];
        return e.approved ? e.payee : address(0);
    }
}

