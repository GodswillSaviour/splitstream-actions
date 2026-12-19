import process from 'node:process';
import { runVerifyManifestCli } from './verify-manifest.js';

/**
 * Standalone manifest verifier.
 *
 * Loads `manifests/cycle-<id>.json`, validates the manifest format version and
 * shape, re-derives the Merkle root from the payout entries, and compares it
 * with the stored root. Exits non-zero on a missing, malformed, unsupported, or
 * mismatched manifest.
 */
process.exitCode = runVerifyManifestCli(process.argv.slice(2), process.cwd());
