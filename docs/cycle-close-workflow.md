# Cycle-close workflow inputs, variables, and secrets

This page lists the values read by .github/workflows/cycle-close.yml and the
local action it invokes.

## Manual workflow inputs

| Input | Default | Required / effect |
|---|---|---|
| cycle_pool_amount | Empty | Required for every manual run; positive base-10 integer string in stroops. |
| cycle_id | Empty | Required for cycle 0 and dry runs; otherwise inferred from the highest committed manifest. |
| since | Empty | Required for cycle 0 and dry runs; otherwise the last manifest generatedAt sets the start boundary. |
| dry_run | false | Computes the manifest and Merkle root, skipping RPC queries, relay, and manifest commit. |
| commit_manifest | true | On successful non-dry manual runs, controls whether the workflow commits the manifest. |

The scheduled run has no dispatch inputs. It reads CYCLE_POOL_AMOUNT and
CYCLE_ID from repository variables, forces dry_run=false, and leaves since
empty. After cycle 0, the committed manifest supplies the cycle ID and start
time. Run cycle 0 manually because the schedule cannot supply since.

## Local action inputs

| Action input | Default | Description |
|---|---|---|
| cycle_pool_amount | Required; no default | Positive decimal integer string in stroops. Supplied from the dispatch input or CYCLE_POOL_AMOUNT. |
| cycle_id | Empty | Explicit cycle ID; required for cycle 0 and dry runs. |
| since | Empty | ISO 8601 start time; required for cycle 0 and dry runs. |
| dry_run | false | Skip chain queries and relay. |
| config_path | .github/splitstream.yml | Contributor registry path, relative to the checkout. |
| rpc_url | Empty | Optional Soroban RPC override. Empty selects the endpoint for the registry network: SDF testnet or Gateway mainnet. |
| manifest_dir | manifests | Generated manifest directory, relative to the checkout. |
| malware_scan | true | Scan the checkout; high or critical findings fail the action. |

config_path, rpc_url, manifest_dir, and malware_scan are not manual workflow
inputs. The workflow leaves them unset, so action defaults apply. To expose or
change them, edit the uses: ./ step in cycle-close.yml.

## Repository variables

| Variable | Default | Used when |
|---|---|---|
| CYCLE_POOL_AMOUNT | Unset | Required on every scheduled run; the workflow guard fails with a setup hint when empty. |
| CYCLE_ID | Unset | Needed only to seed cycle 0 on a scheduled run. Later IDs come from the manifest trail. |

Configure these under Settings → Secrets and variables → Actions → Variables.
There is no safe default pool amount.

## Secrets and token permissions

| Secret or token | Default | Use |
|---|---|---|
| GITHUB_TOKEN | GitHub-provided secrets.GITHUB_TOKEN | Required every run to read closed PRs and issues. The workflow token also commits and pushes a successful non-dry manifest. |
| ORACLE_SECRET_KEY | Unset | Required for non-dry runs to sign the relay; its public key must match oracleAccount in the registry. Dry runs do not need it. |
| FEE_BUMP_SECRET_KEY | Unset | Optional separate signer for a fee-bump envelope. |

The workflow requests contents: write, issues: read, and pull-requests: read.
Keep Stellar secret keys in GitHub Secrets. Never put them in the registry,
repository variables, logs, or committed files. The fee-bump key is optional.

Related guides: relay-failure-playbook.md and
manifest-audit-and-rollback.md.
