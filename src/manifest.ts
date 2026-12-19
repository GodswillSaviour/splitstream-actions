import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMerkleRoot, MerkleError } from './merkle.js';
import { describeError, findContributor, type SplitstreamConfig } from './registry.js';
import { getMerkleProof, type MerkleTree } from './merkle.js';

/**
 * Issue-count -> payout computation. The formula is FROZEN (shared contract
 * with splitstream-core and splitstream-sdk-cli):
 *
 *   contributor_amount = floor(cycle_pool_amount * contributor_issues_closed / total_issues_closed_this_cycle)
 *
 * A qualifying issue is any issue closed via a merged PR containing a
 * recognized closing keyword — no label of any kind is required. `cycle_pool_amount`
 * is an explicit workflow input in stroops (never inferred). The
 * integer-division remainder is never silently dropped and never redistributed:
 * it is recorded as `dustRemainder` and left in the vault for a future reserve
 * sweep. All monetary amounts are decimal strings end-to-end — BigInt only at
 * the point of use, never JS number.
 */

export class ManifestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManifestError';
  }
}

export interface PayoutEntry {
  github: string;
  stellar: string;
  /** Distinct issues closed by this contributor's PRs this cycle. */
  issuesClosed: number;
  /** Stroops as a decimal string. */
  amount: string;
  /** Bottom-up hex-encoded 32-byte Merkle proof siblings for direct claims. */
  proof?: string[];
}

export interface PayoutResult {
  entries: PayoutEntry[];
  totalIssuesClosed: number;
  /** Stroops as a decimal string. */
  totalDistributed: string;
  /** Stroops as a decimal string; pool - sum(amounts). */
  dustRemainder: string;
}

/**
 * Manifest format version. Version 1 is the initial versioned distribution
 * manifest format. Bump this integer when the manifest JSON shape or the
 * meaning of any field changes in a way consumers must distinguish. New
 * manifests written by buildManifest() always carry this version.
 */
export const MANIFEST_FORMAT_VERSION = 1;

export interface DistributionManifest {
  /** Manifest format version (currently 1). */
  version: number;
  cycleId: number;
  generatedAt: string;
  /** Stroops as a decimal string. */
  poolAmount: string;
  totalIssuesClosed: number;
  entries: PayoutEntry[];
  /** Stroops as a decimal string. */
  dustRemainder: string;
  /** Hex-encoded 32-byte Merkle root over the payout leaves. */
  merkleRoot: string;
}

export function computePayouts(
  issuesByGithub: Map<string, number>,
  registry: SplitstreamConfig,
  poolAmount: bigint,
): PayoutResult {
  if (poolAmount <= 0n) {
    throw new ManifestError(
      `cycle_pool_amount must be a positive integer (stroops), got ${poolAmount}`,
    );
  }

  const totalIssuesClosed = [...issuesByGithub.values()].reduce((sum, count) => sum + count, 0);
  if (totalIssuesClosed <= 0) {
    throw new ManifestError(
      'no issues were closed this cycle; refusing to compute a distribution over a zero-issue cycle',
    );
  }

  const entries: PayoutEntry[] = [];
  for (const [github, issuesClosed] of issuesByGithub) {
    const contributor = findContributor(registry, github);
    if (contributor === undefined) {
      // countIssuesByContributor() guarantees membership; reaching this is a bug, fail loudly.
      throw new ManifestError(
        `internal error: contributor '${github}' has closed issues but is missing from the registry`,
      );
    }
    const amount = (poolAmount * BigInt(issuesClosed)) / BigInt(totalIssuesClosed); // floor
    entries.push({
      github: contributor.github,
      stellar: contributor.stellar,
      issuesClosed,
      amount: amount.toString(),
    });
  }

  // Deterministic review order: most issues closed first, then handle.
  entries.sort((a, b) => b.issuesClosed - a.issuesClosed || a.github.localeCompare(b.github));

  const totalDistributed = entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
  const dustRemainder = poolAmount - totalDistributed;

  return {
    entries,
    totalIssuesClosed,
    totalDistributed: totalDistributed.toString(),
    dustRemainder: dustRemainder.toString(),
  };
}

export interface ManifestWindow {
  cycleId: number;
  /** `generatedAt` of the last committed manifest — the new cycle's `since` boundary. */
  generatedAt: string;
}

/**
 * Finds the last posted cycle from this repo's committed audit trail
 * (`manifests/cycle-<id>.json`), which is the source of truth for the next
 * cycle's window — the deployed contract cannot enumerate cycles.
 *
 * Returns `null` when no manifest exists yet (cycle 0 — the caller falls back
 * to the `since`/`cycle_id` workflow inputs). Throws on a corrupt audit trail
 * (unreadable directory, malformed JSON, missing `generatedAt`, or a filename
 * whose `<id>` disagrees with the manifest's `cycleId`) — never guesses.
 */
export function readLastManifestWindow(manifestDir: string): ManifestWindow | null {
  let entries;
  try {
    entries = readdirSync(manifestDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null; // no audit trail yet — this is cycle 0
    }
    throw new ManifestError(
      `cannot read manifest directory '${manifestDir}': ${describeError(err)}`,
      { cause: err },
    );
  }

  // cycle-<id>.json only — dry-run artifacts (cycle-<id>.dry-run.json) never count.
  const ids = entries
    .filter((entry) => entry.isFile())
    .map((entry) => /^cycle-(\d+)\.json$/.exec(entry.name))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]))
    .filter((id) => Number.isSafeInteger(id));
  if (ids.length === 0) return null;

  const lastCycleId = Math.max(...ids);
  const path = join(manifestDir, `cycle-${lastCycleId}.json`);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ManifestError(`cannot read committed manifest '${path}': ${describeError(err)}`, {
      cause: err,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ManifestError(`committed manifest '${path}' is not valid JSON: ${describeError(err)}`, {
      cause: err,
    });
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ManifestError(`committed manifest '${path}' must be a JSON object`);
  }

  // Legacy manifests predate the version field. Keep the cycle-window audit
  // trail readable for them, but never silently accept an unsupported version.
  const version = (parsed as { version?: unknown }).version;
  if (version !== undefined && version !== MANIFEST_FORMAT_VERSION) {
    throw new ManifestError(
      `committed manifest '${path}' has unsupported version ${JSON.stringify(version)}; ` +
        `expected ${MANIFEST_FORMAT_VERSION}`,
    );
  }

  const cycleId = (parsed as { cycleId?: unknown }).cycleId;
  if (cycleId !== lastCycleId) {
    throw new ManifestError(
      `committed manifest '${path}' has cycleId=${cycleId}; filename and content disagree`,
    );
  }
  const generatedAt = (parsed as { generatedAt?: unknown }).generatedAt;
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) {
    throw new ManifestError(
      `committed manifest '${path}' is missing a valid generatedAt timestamp`,
    );
  }
  return { cycleId: lastCycleId, generatedAt };
}

export interface ManifestValidationOptions {
  /** Label used in validation errors, usually the manifest file path. */
  source?: string;
  /**
   * Treat a missing version as legacy format version 1. Used only for
   * compatibility with manifests written before the version field existed.
   */
  allowLegacyUnversioned?: boolean;
}

function manifestLabel(options: ManifestValidationOptions): string {
  return options.source === undefined ? 'manifest' : `manifest '${options.source}'`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

/**
 * Validates a parsed manifest and its format version.
 *
 * Strict callers (such as verify:manifest) must reject a missing or unsupported
 * version. Cycle-window discovery may opt into `allowLegacyUnversioned` so
 * older committed manifests without `version` remain readable as v1.
 */
export function validateManifest(
  raw: unknown,
  options: ManifestValidationOptions = {},
): DistributionManifest {
  const label = manifestLabel(options);
  const fail = (message: string): never => {
    throw new ManifestError(`${label}: ${message}`);
  };

  if (!isRecord(raw)) fail('must be a JSON object');
  const obj = raw as Record<string, unknown>;

  let version: number;
  if (obj.version === undefined) {
    if (!options.allowLegacyUnversioned) {
      fail(`missing required version field (expected ${MANIFEST_FORMAT_VERSION})`);
    }
    version = MANIFEST_FORMAT_VERSION;
  } else if (
    typeof obj.version !== 'number' ||
    !Number.isSafeInteger(obj.version) ||
    obj.version !== MANIFEST_FORMAT_VERSION
  ) {
    fail(`unsupported version ${JSON.stringify(obj.version)}; expected ${MANIFEST_FORMAT_VERSION}`);
    version = MANIFEST_FORMAT_VERSION; // unreachable; keeps strict TS control flow happy
  } else {
    version = obj.version;
  }

  if (!isNonNegativeSafeInteger(obj.cycleId)) {
    fail('cycleId must be a non-negative integer');
  }
  if (typeof obj.generatedAt !== 'string' || Number.isNaN(Date.parse(obj.generatedAt))) {
    fail('generatedAt must be a valid ISO 8601 timestamp');
  }
  if (!isDecimalString(obj.poolAmount) || BigInt(obj.poolAmount) <= 0n) {
    fail('poolAmount must be a positive decimal string (stroops)');
  }
  if (!isNonNegativeSafeInteger(obj.totalIssuesClosed) || obj.totalIssuesClosed === 0) {
    fail('totalIssuesClosed must be a positive integer');
  }
  if (!Array.isArray(obj.entries) || obj.entries.length === 0) {
    fail('entries must be a non-empty array');
  }
  if (!isDecimalString(obj.dustRemainder)) {
    fail('dustRemainder must be a non-negative decimal string (stroops)');
  }
  if (typeof obj.merkleRoot !== 'string' || !/^[0-9a-fA-F]{64}$/.test(obj.merkleRoot)) {
    fail('merkleRoot must be exactly 64 hex characters');
  }

  const entries: PayoutEntry[] = (obj.entries as unknown[]).map((entry, index) => {
    if (!isRecord(entry)) fail(`entries[${index}] must be an object`);
    const item = entry as Record<string, unknown>;
    if (typeof item.github !== 'string' || item.github.length === 0) {
      fail(`entries[${index}].github must be a non-empty string`);
    }
    if (typeof item.stellar !== 'string' || item.stellar.length === 0) {
      fail(`entries[${index}].stellar must be a non-empty string`);
    }
    if (
      !isNonNegativeSafeInteger(item.issuesClosed) ||
      (item.issuesClosed as number) === 0
    ) {
      fail(`entries[${index}].issuesClosed must be a positive integer`);
    }
    if (!isDecimalString(item.amount)) {
      fail(`entries[${index}].amount must be a non-negative decimal string (stroops)`);
    }
    return {
      github: item.github as string,
      stellar: item.stellar as string,
      issuesClosed: item.issuesClosed as number,
      amount: item.amount as string,
    };
  });

  return {
    version,
    cycleId: obj.cycleId as number,
    generatedAt: obj.generatedAt as string,
    poolAmount: obj.poolAmount as string,
    totalIssuesClosed: obj.totalIssuesClosed as number,
    entries,
    dustRemainder: obj.dustRemainder as string,
    merkleRoot: obj.merkleRoot as string,
  };
}

export interface ManifestVerification {
  manifest: DistributionManifest;
  /** Lowercase hex Merkle root re-derived from the manifest entries. */
  computedRoot: string;
}

/**
 * Validates a manifest and re-derives its Merkle root from the payout entries.
 * Throws ManifestError when the manifest is malformed or the stored root does
 * not match the re-derived root.
 */
export function verifyManifest(
  raw: unknown,
  options: ManifestValidationOptions = {},
): ManifestVerification {
  const label = manifestLabel(options);
  const manifest = validateManifest(raw, options);

  let computedRoot: string;
  try {
    computedRoot = buildMerkleRoot(
      manifest.entries.map((entry) => ({ stellar: entry.stellar, amount: BigInt(entry.amount) })),
    ).root.toString('hex');
  } catch (err) {
    if (err instanceof MerkleError) {
      throw new ManifestError(`${label}: cannot derive Merkle root: ${err.message}`, { cause: err });
    }
    throw err;
  }

  const storedRoot = manifest.merkleRoot.toLowerCase();
  if (storedRoot !== computedRoot) {
    throw new ManifestError(
      `${label}: merkleRoot mismatch: stored ${storedRoot}, re-derived ${computedRoot}`,
    );
  }
  return { manifest, computedRoot };
}

export function buildManifest(opts: {
  cycleId: number;
  poolAmount: string;
  totalIssuesClosed: number;
  entries: PayoutEntry[];
  dustRemainder: string;
  merkleRoot: string;
  /** When supplied, attaches per-contributor hex Merkle proof siblings to every entry. */
  merkle?: MerkleTree;
  generatedAt?: string;
}): DistributionManifest {
  const entries =
    opts.merkle === undefined
      ? opts.entries
      : opts.entries.map((entry) => ({
          ...entry,
          proof: getMerkleProof(opts.merkle!, entry.stellar, BigInt(entry.amount)).map((sibling) =>
            sibling.toString('hex'),
          ),
        }));

  return {
    version: MANIFEST_FORMAT_VERSION,
    cycleId: opts.cycleId,
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    poolAmount: opts.poolAmount,
    totalIssuesClosed: opts.totalIssuesClosed,
    entries,
    dustRemainder: opts.dustRemainder,
    merkleRoot: opts.merkleRoot,
  };
}