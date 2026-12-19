# Running a local dry run

A local dry run exercises the real action against GitHub and writes a manifest,
but does not query Stellar, relay a root, or require an oracle secret. Use it to
check the registry, token permissions, cycle window, and resulting manifest
before a cycle.

## Requirements

- Node.js 24 and npm.
- The repository checkout, with a valid `.github/splitstream.yml`.
- A read-only GitHub token with pull-request read access to every repository
  listed in the registry. Do not use an oracle or fee-bump secret for a dry run.

Install dependencies and build the action:

```bash
npm ci
npm run build
```

Set `GITHUB_TOKEN` to a read-only token. For example, if the GitHub CLI is
authenticated with an account that can access all registry repositories:

```bash
GITHUB_TOKEN="$(gh auth token)" \
INPUT_CYCLE_POOL_AMOUNT=100000000 \
INPUT_CYCLE_ID=0 \
INPUT_SINCE=2026-01-01T00:00:00Z \
INPUT_DRY_RUN=true \
INPUT_MANIFEST_DIR=/tmp/splitstream-dry-run \
node dist/index.js
```

Replace the pool amount, cycle id, and start timestamp with the values for the
window you want to inspect. `cycle_pool_amount` is a positive integer string in
stroops. The `cycle_id` and `since` inputs are both required in dry-run mode,
even when a prior manifest exists. The manifest directory can be changed to any
writable location; using `/tmp` keeps the generated file out of the checkout.
If `gh auth token` returns a token with broader permissions, create or select a
fine-grained token limited to read-only pull-request access instead.

The action reads `.github/splitstream.yml` by default. To use a different
registry, set `INPUT_CONFIG_PATH` to its path. Keep the malware scan enabled
(the default) when running the action.

The output includes the merged-PR count, issue counts, total pool, dust
remainder, and Merkle root. The generated file is
`/tmp/splitstream-dry-run/cycle-0.dry-run.json` for the values above. Review
its entries and root before running a live cycle.

`GITHUB_TOKEN` is sent to GitHub's API to read merged pull requests. Never put
the token in the registry, a command-line argument, a checked-in file, or
debug output. Do not commit the generated dry-run manifest unless you
intentionally want to retain it.
