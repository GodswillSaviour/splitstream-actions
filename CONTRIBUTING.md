# Contributing to splitstream-actions

## Git workflow — non-negotiable

Same as splitstream-core:

- **Never `git add .`** — stage exactly what belongs to the change.
- **One commit per logical unit** — a feature, a fix, a doc, not a grab-bag.
- **Push immediately** after each commit; keep the branch short-lived.
- **Conventional commit format**: `feat(...)`, `fix(...)`, `test(...)`,
  `docs(...)`, `chore(...)`, `refactor(...)`.

Reference build sequence (each is its own commit):

```
chore(scaffold): initialize action.yml, package.json, tsconfig
feat(schema): add zod schema for splitstream.yml
feat(registry): load and validate contributor registry
feat(ingest): fetch merged PRs and extract closing issue references
feat(counts): count distinct issues closed per contributor
feat(manifest): compute payout amounts and dust remainder
feat(merkle): leaf hashing matching splitstream-core
test(merkle): cross-language golden test against splitstream-core fixture
feat(merkle): sorted-pair tree construction and root computation
feat(relay): build and submit post_cycle_root via Soroban RPC
feat(workflow): wire cycle-close.yml schedule trigger
test: schema validator unit tests
test: counts and manifest payout-formula unit tests
test: end-to-end testnet relay integration test (gated)
docs: add README, CONTRIBUTING, SECURITY
```

## Contribution tracking

The cycle-close Action credits contributions by scanning the **body** of each
merged PR for GitHub closing keywords (`src/ingest.ts`). For a PR to be
counted:

- Put the closing keyword directly in the **PR description** — comments and
  commit messages are not scanned.
- Use a recognized keyword: `close`, `closes`, `closed`, `fix`, `fixes`,
  `fixed`, `resolve`, `resolves`, or `resolved`, followed by the issue number —
  e.g. `Closes #121`. The issue closes automatically when the PR merges.
- Reference issues in the same repository (`#123` or `/issues/123`):
  `owner/repo#123` cross-repository references are not counted.
- Keywords inside code blocks, blockquotes, or HTML comments are ignored.
- Do not add references by editing the description after merge — post-merge
  body edits are detected and flagged for manual verification before payout.

## Non-negotiables checklist

- [ ] Merkle leaf hashing verified byte-identical to splitstream-core via the
      golden test — never skip this before relaying a real cycle.
- [ ] Relay secret never logged, never committed, never echoed in a workflow
      debug step.
- [ ] All monetary amounts are strings/BigInt, never JS `number`.
- [ ] `dustRemainder` always explicitly computed and recorded — never silently
      dropped, never auto-redistributed.
- [ ] The Action fails loudly (non-zero exit, `core.setFailed`) on any registry
      validation error, RPC submission failure, or unconfirmed transaction.
- [ ] `contracts/vault` keeps the `post_cycle_root` / `get_cycle_info` ABI and
      the frozen Merkle leaf format — both are on-chain protocol surface. Any
      deliberate change needs the golden fixture regenerated on **both** sides
      in the same commit.
- [ ] `cargo test --workspace` and `stellar contract build` stay green for
      contract changes.

## Layout

```
src/index.ts                 orchestrator (inputs -> pipeline -> relay)
src/registry.ts              loads + validates splitstream.yml
src/ingest.ts                Octokit: merged PRs + closing refs (no label reading)
src/counts.ts                distinct closed issues per contributor
src/manifest.ts              floor payout formula + dust remainder + manifest
src/merkle.ts                leaf XDR hashing + sorted-pair tree
src/relay.ts                 Soroban RPC: cycle query, build/sign/submit/confirm
schemas/splitstream.schema.ts  zod schema (exported for reuse/tests)
schemas/distribution-manifest.schema.json  JSON Schema for distribution manifests
Cargo.toml                   Rust workspace root (contract build profile)
contracts/vault/src/         Soroban vault: lib, storage, merkle, claims, errors
contracts/vault/src/test.rs  Rust tests incl. the shared golden Merkle fixture
```

## Testing

```bash
npm run typecheck   # strict TS, no implicit any
npm test            # vitest — unit tests always run
npm run build       # ncc bundles dist/index.js and dist/scan/index.js
npm run scan        # malware scan of the checkout — CI runs this on every PR
npm run scan -- --history            # also scan every line ever added in git history
npm run scan -- --history=main..HEAD # limit the history scan to a revision range
npm run scan -- --sarif scan.sarif   # write findings as SARIF 2.1.0 for GitHub code scanning

cargo test --workspace   # contract unit tests (incl. cross-language Merkle golden)
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
stellar contract build --package splitstream-vault
```

Unit suites: `registry`, `counts`, `manifest`, `merkle` (golden), `ingest`, and
the Rust `contracts/vault` suite. `test/fixtures/merkle.golden.json` is the
single source of truth for both languages: `src/merkle.ts` and
`contracts/vault/src/merkle.rs` are each asserted against it.

### Testnet integration tests (gated)

`test/relay.integration.test.ts` runs only when every gate is set:

```bash
RUN_RELAY_INTEGRATION=1 \
SOROBAN_RPC_URL=https://soroban-testnet.stellar.org \
SPLITSTREAM_VAULT_CONTRACT=C... \
ORACLE_SECRET_KEY=S... \
npm test
```

- Read-only tests: `queryCycleInfo` + `ledgerCloseTime` against testnet.
- The state-changing submit test additionally requires `RUN_RELAY_SUBMIT=1` —
  it posts a real `post_cycle_root` with a deliberately absurd cycle id
  (`999999`) so it can never collide with a real cycle. Run it only against a
  throwaway vault/contract.

## Merkle golden fixture

`test/fixtures/merkle.golden.json` is the single source of truth shared by both
implementations:

- **TypeScript producer** — `src/merkle.ts`. `test/merkle.test.ts` reads the
  fixture and asserts the leaf pre-image, leaf hash, 3-leaf root, and 4-leaf root.
- **Rust verifier** — `contracts/vault/src/merkle.rs`. `contracts/vault/src/test.rs`
  hardcodes the same leaf hash (`leaf_hash_matches_the_typescript_golden_fixture`),
  `GOLDEN3_ROOT`, and `GOLDEN4_ROOT`.

The fixture pins the 64-byte leaf pre-image (`leaf.leafPayloadHex`), the leaf hash
(`leaf.leafHex`) for one `(address, amount)` pair, and two tree roots:
`tree3.rootHex` (odd-node promotion) and `tree4.rootHex`. The values were derived
independently from the XDR layout (ScVal-form `ToXdr`, cross-checked against
soroban-sdk's Rust source), but the **authoritative check is the Rust
implementation**: `contracts/vault/src/merkle.rs` and splitstream-core's frozen
`merkle.rs`.

### Regenerating the fixture (TS + Rust, one commit)

Regenerate both sides together whenever `src/merkle.ts`,
`contracts/vault/src/merkle.rs`, or splitstream-core's `merkle.rs` changes. The
fixture inputs (the addresses and amounts) stay fixed unless the change is
deliberately about the inputs. Never re-pin the fixture just to make a failing
test pass — the fixture is pinned to the contract's implementation, not this
repo's.

1. **Regenerate on the Rust side first (authoritative).** Add this temporary
test to `contracts/vault/src/test.rs` (it reuses the `addr`, `leaf_hash`,
`root_of`, `leaves_of`, `GOLDEN3`, and `GOLDEN4` helpers already in that file)
and run it:

   ```rust
   #[test]
   fn print_golden_fixture_values() {
       use soroban_sdk::xdr::ToXdr;

       fn hex(bytes: &[u8]) -> std::string::String {
           let mut out = std::string::String::new();
           for byte in bytes {
               out.push_str(&std::format!("{byte:02x}"));
           }
           out
       }

       let env = Env::default();
       let contributor = addr(
           &env,
           "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
       );
       let amount = 1_052_631_578i128;

       let mut payload: std::vec::Vec<u8> = std::vec::Vec::new();
       contributor
           .to_xdr(&env)
           .into_iter()
           .for_each(|byte| payload.push(byte));
       amount
           .to_xdr(&env)
           .into_iter()
           .for_each(|byte| payload.push(byte));

       std::println!("leafPayloadHex={}", hex(&payload));
       std::println!(
           "leafHex={}",
           hex(&leaf_hash(&env, &contributor, amount).to_array())
       );
       std::println!(
           "tree3.rootHex={}",
           hex(&root_of(&env, &leaves_of(&env, &GOLDEN3)).to_array())
       );
       std::println!(
           "tree4.rootHex={}",
           hex(&root_of(&env, &leaves_of(&env, &GOLDEN4)).to_array())
       );
   }
   ```

   ```bash
   cargo test --workspace print_golden_fixture_values -- --nocapture
   ```

   The output prints `leafPayloadHex`, `leafHex`, `tree3.rootHex`, and
   `tree4.rootHex`. When the change originates in splitstream-core, also
   cross-check against its `merkle::leaf_hash` + `hash_pair` as described under
   the cross-check record below.

2. **Regenerate on the TypeScript side.** Node 24 runs `src/merkle.ts` directly,
   so no build step is needed. From the repository root, run:

   ```bash
   node --input-type=module -e '
   import { readFileSync } from "node:fs";
   import { buildMerkleRoot, leafHash, leafPayload } from "./src/merkle.ts";
   const fixture = JSON.parse(readFileSync("test/fixtures/merkle.golden.json", "utf8"));
   const amount = BigInt(fixture.leaf.amount);
   console.log("leafPayloadHex=" + leafPayload(fixture.leaf.stellar, amount).toString("hex"));
   console.log("leafHex=" + leafHash(fixture.leaf.stellar, amount).toString("hex"));
   for (const key of ["tree3", "tree4"]) {
     const leaves = fixture[key].leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }));
     console.log(key + ".rootHex=" + buildMerkleRoot(leaves).root.toString("hex"));
   }
   '
   ```

   It prints the same four keys. If any output differs, **fix `src/merkle.ts`
   first**, then repeat step 2 until both sides print identical values. Do not
   edit the fixture to hide a mismatch between the two implementations.

3. **Update both sides in one commit.** Once the Rust and TypeScript outputs are
   identical:

   - Update `test/fixtures/merkle.golden.json`: `leaf.leafPayloadHex`,
     `leaf.leafHex`, `tree3.rootHex`, and `tree4.rootHex` (plus the leaf arrays
     only if the inputs changed).
   - Update `contracts/vault/src/test.rs`: the `hex32(...)` leaf literal in
     `leaf_hash_matches_the_typescript_golden_fixture`, `GOLDEN3_ROOT`,
     `GOLDEN4_ROOT`, and `GOLDEN3` / `GOLDEN4` if the inputs changed.
   - Remove the temporary `print_golden_fixture_values` test.
   - Update the cross-check record below and the fixture `$comment` if the values
     or date changed.
   - Run `npm run check`, `cargo test --workspace`,
     `cargo fmt --all -- --check`, and
     `cargo clippy --workspace --all-targets -- -D warnings`.

   Commit the fixture, the Rust test constants, any `src/merkle.ts` fix, and the
   cross-check record together in **one commit** — for example
   `test(merkle): regenerate cross-language golden fixture`. Never split the TS
   and Rust updates across commits, and never leave the branch with the two
   sides pinned to different values.

### Cross-check record — VERIFIED

On **2026-09-10** the fixture was cross-checked byte-for-byte against the live
splitstream-core Rust implementation (`merkle::leaf_hash` + `hash_pair`, soroban-sdk
27.0.6) via a throwaway `cargo test` on a checkout of
`Oyinkans0la12/splitstream-core@main`. All three fixture values matched:

| Value | splitstream-core Rust output | Match |
|---|---|---|
| `leaf` for `GAAAA…WHF` / `1052631578` | `e89c8b63…33c206` | ✅ identical |
| `tree3.rootHex` | `42cb7efad0…0663f94f` | ✅ identical |
| `tree4.rootHex` | `b9f5a8aefae…36197b24` | ✅ identical |

No change to `src/merkle.ts` was needed — the golden fixture is authoritative and
pinned by the Rust contract. If a future splitstream-core change ever alters
`merkle.rs` (it is frozen — treat any change as a breaking protocol change),
re-run this cross-check before trusting relayed roots.

```rust
// In splitstream-core's tests (soroban-sdk):
use soroban_sdk::{xdr::{ToXdr, Hash}, Address, Env};

#[test]
fn leaf_hash_golden() {
    let env = Env::default();
    let address = Address::from_string(&env, &String::from_str(&env, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"));
    let amount: i128 = 1052631578;
    let mut buf = Vec::new();
    address.to_xdr(&env).into_iter().for_each(|b| buf.push(b));
    // or: buf.extend(address.to_xdr(&env).to_vec());
    buf.extend(amount.to_xdr(&env).to_vec());
    let hash = env.crypto().sha256(&buf.into());
    println!("leaf_hex={}", hex::encode(hash.to_array()));
    // Expect: e89c8b63a02273483139b1e3ebeda17e3354993ebf3a8da9400a52d79c33c206
}
```

Then confirm `test/merkle.test.ts` still passes; if the Rust value differs,
**fix `src/merkle.ts` first** — nothing else in this repo matters until leaf
hashing matches the contract. Update the fixture only after the implementations
agree, and record the regenerated values in the same commit.

The tree fixtures (3-leaf with an odd-node promotion, 4-leaf) use the same leaf
format with ascending-pubkey-byte leaf order and sorted-pair hashing; mirror the
same procedure in splitstream-core's `merkle.rs` tests.