# Registry reference

The registry is `.github/splitstream.yml` in the repository running the
action. It identifies the repositories to scan, the contributors eligible for
payout, and the Stellar contracts and network to use. It is validated strictly
against [`schemas/splitstream.schema.ts`](../schemas/splitstream.schema.ts):
unknown keys and invalid values fail the run.

## Fields

| Field | Type | Example | Rules |
|---|---|---|---|
| `version` | integer literal | `1` | Must be `1`. |
| `repos` | array of objects | See below. | Must contain at least one repository; duplicate owner/name pairs are rejected case-insensitively. |
| `repos[].owner` | non-empty string | `your-org` | GitHub organization or account that owns the repository. |
| `repos[].name` | non-empty string | `splitstream-core` | Repository name. |
| `contributors` | array of objects | See below. | Must contain at least one contributor; duplicate GitHub handles are rejected case-insensitively. |
| `contributors[].github` | string | `octocat` | GitHub handle: 1–39 alphanumeric characters or hyphens, with no leading or trailing hyphen. |
| `contributors[].stellar` | string | `GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF` | Checksum-verified Stellar ed25519 public key (`G...`). |
| `oracleAccount` | string | `GCWSW5ZMOHGEBLUFKL7PZGPZKW3OMMDCAT4OMBFKWHXNIUGWGG43HQ7C` | Checksum-verified `G...` public key. Must match the vault's configured oracle and the public key for `ORACLE_SECRET_KEY`. |
| `tokenContract` | string | `CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526` | Checksum-verified Stellar contract id (`C...`) for the SEP-41 token. |
| `vaultContract` | string | `CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ` | Checksum-verified Stellar contract id (`C...`) for the vault. Required. |
| `network` | string enum | `testnet` | Must be `testnet` or `mainnet`; selects the default RPC endpoint. |

`repos` and `contributors` are arrays of objects, not strings. The following
complete example uses valid sample strkeys from the registry schema tests; use
the real organization, contributor addresses, and deployed contract ids for
your treasury:

```yaml
version: 1
repos:
  - owner: your-org
    name: splitstream-core
  - owner: your-org
    name: splitstream-actions
contributors:
  - github: octocat
    stellar: GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF
oracleAccount: GCWSW5ZMOHGEBLUFKL7PZGPZKW3OMMDCAT4OMBFKWHXNIUGWGG43HQ7C
tokenContract: CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526
vaultContract: CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ
network: testnet
```

Stellar addresses and contract ids are validated for their version and
checksum, not just their first character and length. Replace the sample values
with real deployment values before running a cycle. The action rejects
additional top-level fields, so a misspelling such as `vaultContractt` fails
instead of being silently ignored.

See [For maintainers](./for-maintainers.md#the-registry--githubsplitstreamyml)
for operational guidance and [Running a local dry run](./local-dry-run.md)
for a token-based local check.
