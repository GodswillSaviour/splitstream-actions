import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildManifest } from '../src/manifest.js';
import { buildMerkleRoot } from '../src/merkle.js';
import { loadRegistry } from '../src/registry.js';
import { runVerifyManifestCli } from '../src/verify-manifest.js';

const REGISTRY = loadRegistry(join(import.meta.dirname, 'fixtures', 'splitstream.valid.yml'));

const ENTRIES = [
  {
    github: 'octocat',
    stellar: REGISTRY.contributors[0]!.stellar,
    issuesClosed: 3,
    amount: '3750000000',
  },
  {
    github: 'some-dev',
    stellar: REGISTRY.contributors[1]!.stellar,
    issuesClosed: 1,
    amount: '1250000000',
  },
];

function validRoot(): string {
  return buildMerkleRoot(
    ENTRIES.map((entry) => ({ stellar: entry.stellar, amount: BigInt(entry.amount) })),
  ).root.toString('hex');
}

function validManifest(cycleId = 1) {
  return buildManifest({
    cycleId,
    poolAmount: '5000000000',
    totalIssuesClosed: 4,
    entries: ENTRIES,
    dustRemainder: '0',
    merkleRoot: validRoot(),
    generatedAt: '2026-09-08T00:00:00.000Z',
  });
}

function run(args: string[], cwd: string) {
  const logs: string[] = [];
  const errors: string[] = [];
  const code = runVerifyManifestCli(args, cwd, {
    log: (message) => logs.push(message),
    error: (message) => errors.push(message),
  });
  return { code, logs, errors };
}

function tempProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'splitstream-verify-'));
  if (Object.keys(files).length > 0) mkdirSync(join(dir, 'manifests'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, 'manifests', name), content);
  }
  return dir;
}

describe('verify:manifest CLI', () => {
  it('verifies valid manifests by default and by cycle id', () => {
    const dir = tempProject({ 'cycle-1.json': JSON.stringify(validManifest(1)) });
    try {
      const all = run([], dir);
      expect(all.code).toBe(0);
      expect(all.errors).toEqual([]);
      expect(all.logs).toHaveLength(1);
      expect(all.logs[0]).toContain('OK: verified');
      expect(all.logs[0]).toContain(`merkleRoot ${validRoot()} matches re-derived root`);

      const byCycle = run(['1'], dir);
      expect(byCycle.code).toBe(0);
      expect(byCycle.logs[0]).toContain('cycle-1.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails with a non-zero exit code when the stored root does not match', () => {
    const bad = { ...validManifest(1), merkleRoot: '00'.repeat(32) };
    const dir = tempProject({ 'cycle-1.json': JSON.stringify(bad) });
    try {
      const result = run([], dir);
      expect(result.code).toBe(1);
      expect(result.logs).toEqual([]);
      expect(result.errors.join('\n')).toContain('merkleRoot mismatch');
      expect(result.errors.join('\n')).toContain(validRoot());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails when the manifest directory or requested manifest file is missing', () => {
    const empty = mkdtempSync(join(tmpdir(), 'splitstream-verify-empty-'));
    const withEmptyDir = tempProject();
    try {
      const noDir = run([], empty);
      expect(noDir.code).toBe(1);
      expect(noDir.errors.join('\n')).toContain('cannot read manifest directory');

      const missingFile = run(['99'], withEmptyDir);
      expect(missingFile.code).toBe(1);
      expect(missingFile.errors.join('\n')).toContain('cannot read manifest');
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(withEmptyDir, { recursive: true, force: true });
    }
  });

  it('fails on malformed JSON, malformed schema, missing version, and unsupported version', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['bad-json', '{not json', /not valid JSON/],
      ['malformed', JSON.stringify({ version: 1 }), /cycleId must be/],
      [
        'missing-version',
        JSON.stringify((({ version: _dropped, ...rest }) => rest)(validManifest(1))),
        /missing required version/,
      ],
      ['unsupported-version', JSON.stringify({ ...validManifest(1), version: 2 }), /unsupported version/],
    ];

    for (const [name, content, pattern] of cases) {
      const dir = tempProject({ 'cycle-1.json': content });
      try {
        const result = run([], dir);
        expect(result.code, name).toBe(1);
        expect(result.errors.join('\n'), name).toMatch(pattern);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
