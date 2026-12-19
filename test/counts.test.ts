import { describe, expect, it } from 'vitest';
import {
  countIssuesByContributor,
  serializeUnregisteredContributors,
} from '../src/counts.js';
import type { Contribution } from '../src/ingest.js';
import { computePayouts, ManifestError } from '../src/manifest.js';
import { loadRegistry } from '../src/registry.js';
import { join } from 'node:path';

const REGISTRY = loadRegistry(join(import.meta.dirname, 'fixtures', 'splitstream.valid.yml'));

function contribution(partial: Partial<Contribution>): Contribution {
  return {
    owner: 'your-org',
    repo: 'splitstream-core',
    prNumber: 1,
    prAuthor: 'octocat',
    prTitle: 'PR',
    issueNumber: 1,
    ...partial,
  };
}

describe('countIssuesByContributor', () => {
  it('counts each distinct issue closed by a contributor\'s PR once', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ issueNumber: 1 }),
        contribution({ issueNumber: 2 }),
        contribution({ prNumber: 2, issueNumber: 2 }), // same issue via a second PR
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(2); // issues #1 and #2, not 3
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('sums a contributor\'s closed issues across repos into one amount', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', issueNumber: 1 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 2 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 3 }),
        contribution({ repo: 'splitstream-sdk-cli', prAuthor: 'some-dev', issueNumber: 4 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(3);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
    expect(attribution.countsByGithub.size).toBe(2);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('distinguishes same-numbered issues in different repos', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', issueNumber: 7 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 7 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(2);
  });

  it('matches registry handles case-insensitively', () => {
    const attribution = countIssuesByContributor(
      [contribution({ prAuthor: 'OctoCAt' })],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('attributes mixed-case spellings of one registered handle to the canonical casing', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'OctoCAT', issueNumber: 1 }),
        contribution({ prAuthor: 'octocat', issueNumber: 2 }),
        contribution({ prAuthor: 'OCTOCAT', issueNumber: 3 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(3); // one canonical entry
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('aggregates mixed-case unregistered logins into one entry, preserving first-seen casing', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'Unregistered-Dev', issueNumber: 1 }),
        contribution({ prAuthor: 'UNREGISTERED-DEV', issueNumber: 2 }),
        contribution({ prAuthor: 'unregistered-dev', issueNumber: 3 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.size).toBe(0);
    expect(attribution.unregistered).toEqual([
      {
        github: 'Unregistered-Dev',
        issues: 3,
        repos: ['your-org/splitstream-core'],
      },
    ]);
  });

  it('excludes unregistered PR authors and reports them loudly', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'not-in-registry', issueNumber: 1 }),
        contribution({ prAuthor: 'not-in-registry', issueNumber: 2 }),
        contribution({ prAuthor: 'octocat', issueNumber: 3 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toEqual([
      expect.objectContaining({ github: 'not-in-registry', issues: 2 }),
    ]);
  });

  it('counts a close -> reopen -> close issue once, credited to the first closer', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prNumber: 10, prAuthor: 'octocat', issueNumber: 5 }), // first close
        contribution({ prNumber: 11, prAuthor: 'octocat', issueNumber: 5 }), // reopened, re-closed
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1); // once, not twice
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('does not credit a later closer for an issue already closed this cycle', () => {
    // Same issue closed by two different authors in one cycle: counted once,
    // attributed to the first merged PR that closed it.
    const attribution = countIssuesByContributor(
      [
        contribution({ prNumber: 10, prAuthor: 'octocat', issueNumber: 5 }),
        contribution({ prNumber: 11, prAuthor: 'some-dev', issueNumber: 5 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(1);
    expect(attribution.countsByGithub.get('some-dev')).toBeUndefined();
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('does not double-count when two distinct issues share a number across repos', () => {
    // Regression: cycle-level dedup keys on owner/repo#issueNumber, so the
    // same issue number in two repos is still two distinct issues.
    const attribution = countIssuesByContributor(
      [
        contribution({ repo: 'splitstream-core', issueNumber: 7 }),
        contribution({ repo: 'splitstream-actions', issueNumber: 7 }),
      ],
      REGISTRY,
    );
    expect(attribution.countsByGithub.get('octocat')).toBe(2);
  });

  it('returns unregistered authors deduplicated, sorted, with sorted repos', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'zulu', issueNumber: 1, repo: 'splitstream-core' }),
        contribution({ prAuthor: 'alpha', issueNumber: 2, repo: 'splitstream-actions' }),
        contribution({ prAuthor: 'alpha', issueNumber: 3, repo: 'splitstream-core' }),
        contribution({ prAuthor: 'alpha', issueNumber: 2, repo: 'splitstream-actions' }), // duplicate close
        contribution({ prAuthor: 'octocat', issueNumber: 1 }), // registered — excluded
        contribution({ prAuthor: 'some-dev', issueNumber: 2 }), // registered — excluded
      ],
      REGISTRY,
    );
    expect(attribution.unregistered).toEqual([
      {
        github: 'alpha',
        issues: 2,
        repos: ['your-org/splitstream-actions', 'your-org/splitstream-core'],
      },
      { github: 'zulu', issues: 1, repos: ['your-org/splitstream-core'] },
    ]);
  });

  it('keeps cycles independent: the same issue closed in a later cycle counts again', () => {
    const cycleOne = countIssuesByContributor(
      [contribution({ prNumber: 10, issueNumber: 5 })],
      REGISTRY,
    );
    const cycleTwo = countIssuesByContributor(
      [contribution({ prNumber: 20, issueNumber: 5 })],
      REGISTRY,
    );
    expect(cycleOne.countsByGithub.get('octocat')).toBe(1);
    expect(cycleTwo.countsByGithub.get('octocat')).toBe(1);
  });

  it('returns an empty unregistered list when every author is registered', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'octocat', issueNumber: 1 }),
        contribution({ prAuthor: 'some-dev', issueNumber: 2 }),
      ],
      REGISTRY,
    );
    expect(attribution.unregistered).toEqual([]);
    expect(attribution.unregistered).toHaveLength(0);
  });

  it('attributes nothing for an empty contribution list', () => {
    const attribution = countIssuesByContributor([], REGISTRY);
    expect(attribution.countsByGithub.size).toBe(0);
    expect(attribution.unregistered).toEqual([]);
    expect(attribution.excluded).toEqual([]);
  });

  it('serializes unregistered contributors as deterministic JSON (empty and populated)', () => {
    expect(serializeUnregisteredContributors([])).toBe('[]');

    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'zulu', issueNumber: 1, repo: 'splitstream-core' }),
        contribution({ prAuthor: 'alpha', issueNumber: 2, repo: 'splitstream-core' }),
        contribution({ prAuthor: 'ALPHA', issueNumber: 3, repo: 'splitstream-actions' }),
      ],
      REGISTRY,
    );
    const serialized = serializeUnregisteredContributors(attribution.unregistered);
    expect(serialized).toBe(
      JSON.stringify([
        {
          github: 'alpha',
          issues: 2,
          repos: ['your-org/splitstream-actions', 'your-org/splitstream-core'],
        },
        {
          github: 'zulu',
          issues: 1,
          repos: ['your-org/splitstream-core'],
        },
      ]),
    );
    expect(JSON.parse(serialized)).toEqual(attribution.unregistered);
  });

  it('excludes maintainer PRs when opted in via excludedAuthors (#86)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'octocat', issueNumber: 1 }),
        contribution({ prAuthor: 'octocat', issueNumber: 2 }),
        contribution({ prAuthor: 'some-dev', issueNumber: 3 }),
      ],
      REGISTRY,
      { excludedAuthors: ['octocat'] },
    );
    expect(attribution.countsByGithub.has('octocat')).toBe(false);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
    expect(attribution.countsByGithub.size).toBe(1);
    expect(attribution.unregistered).toHaveLength(0);
    expect(attribution.excluded).toEqual([
      expect.objectContaining({ github: 'octocat', issues: 2 }),
    ]);
  });

  it('matches excludedAuthors case-insensitively and tolerates leading @ / whitespace (#86)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'OctoCAt', issueNumber: 1 }),
        contribution({ prAuthor: 'some-dev', issueNumber: 2 }),
      ],
      REGISTRY,
      { excludedAuthors: ['  @OCTOCAT  ', ''] },
    );
    expect(attribution.countsByGithub.has('octocat')).toBe(false);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
    expect(attribution.excluded).toHaveLength(1);
  });

  it('records excluded unregistered authors under excluded rather than unregistered (#86)', () => {
    const attribution = countIssuesByContributor(
      [
        contribution({ prAuthor: 'maintainer-bot', issueNumber: 10 }),
        contribution({ prAuthor: 'some-dev', issueNumber: 11 }),
      ],
      REGISTRY,
      { excludedAuthors: ['maintainer-bot'] },
    );
    expect(attribution.unregistered).toHaveLength(0);
    expect(attribution.excluded).toEqual([
      expect.objectContaining({ github: 'maintainer-bot', issues: 1 }),
    ]);
    expect(attribution.countsByGithub.get('some-dev')).toBe(1);
  });

  it('produces a clear error downstream when zero contributions were ingested', () => {
    // Mirror of the index.ts flow: zero contributions -> empty counts map ->
    // computePayouts must refuse loudly rather than emit an empty manifest.
    const { countsByGithub } = countIssuesByContributor([], REGISTRY);
    expect(countsByGithub.size).toBe(0);
    expect(() => computePayouts(countsByGithub, REGISTRY, 1_000_000n)).toThrow(ManifestError);
    expect(() => computePayouts(countsByGithub, REGISTRY, 1_000_000n)).toThrow(
      /no issues were closed this cycle/,
    );
  });

  it('produces a clear error downstream when every contribution is unregistered', () => {
    // PRs merged by non-registry authors still count as contributions in the
    // ingest, but they are never paid — the payable counts map ends up empty.
    const { countsByGithub, unregistered } = countIssuesByContributor(
      [
        contribution({ prAuthor: 'ghost-author', issueNumber: 1 }),
        contribution({ prAuthor: 'ghost-author', issueNumber: 2 }),
      ],
      REGISTRY,
    );
    expect(countsByGithub.size).toBe(0);
    expect(unregistered).toEqual([
      expect.objectContaining({ github: 'ghost-author', issues: 2 }),
    ]);
    expect(() => computePayouts(countsByGithub, REGISTRY, 1_000_000n)).toThrow(ManifestError);
    expect(() => computePayouts(countsByGithub, REGISTRY, 1_000_000n)).toThrow(
      /no issues were closed this cycle/,
    );
  });
});