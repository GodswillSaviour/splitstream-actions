import { describe, expect, it } from 'vitest';
import { countIssuesByContributor } from '../src/counts.js';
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

  it('attributes nothing for an empty contribution list', () => {
    const attribution = countIssuesByContributor([], REGISTRY);
    expect(attribution.countsByGithub.size).toBe(0);
    expect(attribution.unregistered).toHaveLength(0);
    expect(attribution.excluded).toHaveLength(0);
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