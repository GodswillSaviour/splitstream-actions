# Manifest audit trail and rollback policy

Committed manifests named manifests/cycle-<id>.json are append-only audit
records. The highest numbered manifest supplies the next cycle ID and its
generatedAt value supplies the next window start.

## Preserve the audit trail

Editing or removing a manifest can silently rewind or advance the cycle window,
overlap or omit work, and break reproduction of the Merkle root. Therefore:

- Do not amend or force-push a committed manifest.
- Do not delete or rename a bad manifest to make a rerun use an earlier cycle.
- Do not replace a committed file with recalculated values under the same name.
- Do not run another scheduled close while the committed manifest and chain
  state disagree.

## If a cycle looks wrong

1. Pause the next scheduled close. Preserve the original manifest, commit SHA,
   workflow run, and transaction hash.
2. Inspect the transaction and get_cycle_info(cycle_id) on the configured
   network to determine whether a root was posted.
3. If nothing was posted, correct the cause and follow the maintainer recovery
   procedure before resuming. Normal runs infer their next window from the
   committed manifest; there is no general rewind input after a manifest exists.
4. If an incorrect root was posted, use the deployed vault admin
   challenge-and-replace procedure only while the challenge window is open and
   no claim has started. The oracle cannot replace its own root.
5. Record an approved correction separately with the original manifest digest,
   corrected values, reason, approver, and transaction. Keep the original
   cycle file intact.
6. Resume only after maintainers reconcile the cycle ID, window boundary,
   committed evidence, and on-chain root.

Store correction records outside the manifests/cycle-<id>.json naming pattern,
for example in manifests/corrections/. The cycle-window reader ignores those
files, so a correction record documents recovery without changing the
automated cycle cursor. It does not change the on-chain root or authorize a
relay by itself.

Before a real close, use a dry run and review the registry, window, counts,
pool, dust remainder, entries, and Merkle root. After relay, confirm on-chain
readback. See relay-failure-playbook.md for relay recovery and
manifest-reference.md for the file format.
