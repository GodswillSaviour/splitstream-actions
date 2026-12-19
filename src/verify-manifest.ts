import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ManifestError, verifyManifest } from './manifest.js';
import { describeError } from './registry.js';

export interface VerifyCliIo {
  log: (message: string) => void;
  error: (message: string) => void;
}

const CYCLE_MANIFEST_RE = /^cycle-(\d+)\.json$/;

function listCycleManifests(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new ManifestError(`cannot read manifest directory '${dir}': ${describeError(err)}`, {
      cause: err,
    });
  }

  const manifests = entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const match = CYCLE_MANIFEST_RE.exec(entry.name);
      if (match === null) return null;
      const id = Number(match[1]);
      return Number.isSafeInteger(id) ? { id, name: entry.name } : null;
    })
    .filter((item): item is { id: number; name: string } => item !== null)
    .sort((a, b) => a.id - b.id)
    .map((item) => join(dir, item.name));

  if (manifests.length === 0) {
    throw new ManifestError(`no cycle-<id>.json manifests found in '${dir}'`);
  }
  return manifests;
}

function resolveTargets(args: string[], cwd: string): string[] {
  if (args.length > 1) {
    throw new ManifestError('usage: verify:manifest [cycle-id | manifest-file | manifest-dir]');
  }
  const arg = args[0];
  const manifestDir = join(cwd, 'manifests');

  if (arg === undefined) {
    return listCycleManifests(manifestDir);
  }
  if (/^\d+$/.test(arg)) {
    return [join(manifestDir, `cycle-${arg}.json`)];
  }

  const path = resolve(cwd, arg);
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ManifestError(`manifest path does not exist: '${path}'`);
    }
    throw new ManifestError(`cannot access manifest path '${path}': ${describeError(err)}`, {
      cause: err,
    });
  }
  return stat.isDirectory() ? listCycleManifests(path) : [path];
}

/**
 * Verifies manifests by loading JSON, validating the format version and shape,
 * re-deriving the Merkle root from entries, and comparing it with the stored
 * root. With no argument it verifies every `manifests/cycle-<id>.json` in the
 * current working directory. Returns a process exit code: 0 on success, 1 on
 * any missing, malformed, unsupported, or mismatched manifest.
 */
export function runVerifyManifestCli(
  args: string[],
  cwd: string,
  io: VerifyCliIo = console,
): number {
  let targets: string[];
  try {
    targets = resolveTargets(args, cwd);
  } catch (err) {
    io.error(`FAIL: ${describeError(err)}`);
    return 1;
  }

  let failures = 0;
  for (const target of targets) {
    try {
      let raw: string;
      try {
        raw = readFileSync(target, 'utf8');
      } catch (err) {
        throw new ManifestError(`cannot read manifest '${target}': ${describeError(err)}`, {
          cause: err,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new ManifestError(`manifest '${target}' is not valid JSON: ${describeError(err)}`, {
          cause: err,
        });
      }

      const { manifest, computedRoot } = verifyManifest(parsed, { source: target });
      io.log(
        `OK: verified ${target} (cycle ${manifest.cycleId}); merkleRoot ${computedRoot} matches re-derived root`,
      );
    } catch (err) {
      failures++;
      io.error(`FAIL: ${describeError(err)}`);
    }
  }
  return failures === 0 ? 0 : 1;
}
