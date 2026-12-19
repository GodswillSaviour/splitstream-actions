# Relay failure playbook

Use this guide when cycle-close fails during simulation, submission, or
post-relay verification. Preserve the run URL, cycle ID, manifest, RPC endpoint,
and transaction hash before retrying. Never share secret keys in logs or
support requests.

## Start with the failure stage

1. Identify whether the failure occurred during prepareTransaction, submission
   or confirmation, or post-relay readback.
2. Record the registry vaultContract, network, and selected RPC URL (rpc_url
   input or the network default).
3. If a transaction hash exists, inspect it and query get_cycle_info(cycle_id)
   before any retry. A transaction can land after the runner times out.

## Simulation or preparation failure

The action reports prepareTransaction failures before submission.

- Check the registry vaultContract and network. Make sure an rpc_url override
  belongs to that network.
- Confirm the deployed vault accepts post_cycle_root(cycle_id, root,
  total_amount), and that the cycle ID is monotonic and not already posted.
- Check RPC diagnostics for authorization, amount, or contract errors. The
  oracle public key must match oracleAccount; keep the secret private.
- Correct the cause and validate inputs with a dry run before another relay.

Do not change the manifest or bypass the oracle identity check to clear a
simulation error.

## Submission or confirmation timeout

A timeout does not prove the transaction failed.

- If a hash is available, inspect it on the matching network until status is
  final. Do not blindly rerun.
- If successful, compare get_cycle_info(cycle_id) root and total amount with
  the manifest. Record the evidence; do not post that cycle again.
- If failed, inspect the ledger result and RPC diagnostics. Rerun only after
  confirming that the cycle remains unposted.
- If status is still pending or unknown, keep polling or ask the RPC operator.
  Do not submit a second transaction while the first may land.

The vault allows one root per cycle and requires increasing cycle IDs. A retry
after a successful post fails as already posted.

## Missing or mismatched readback

- Stop subsequent cycle runs and preserve the original manifest and hash.
- Verify network, contract ID, cycle ID, manifest merkleRoot, and the sum of
  entries[].amount against the submitted values.
- If the transaction reached another contract or network, do not treat the
  cycle as settled. Correct configuration only after confirming the target.
- Replacing an incorrect root is an admin action, only inside the challenge
  window and before any claim starts. The relay oracle cannot replace its own
  root.
- If the window closed or claims started, pause and escalate to the contract
  maintainers. Do not rewrite the manifest or claim the chain agrees with it.

Before a retry, establish the prior transaction failed or was never submitted,
get_cycle_info shows no cycle for that ID, and the reviewed manifest and
configuration are correct. See manifest-audit-and-rollback.md for audit
artifact recovery.
