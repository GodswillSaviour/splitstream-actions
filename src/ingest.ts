import { getOctokit } from '@actions/github';
import type { RepoRef } from '../schemas/splitstream.schema.js';
import { describeError } from './registry.js';

/**
 * Ingestion layer: crawls every repo in the registry for PRs merged inside the
 * cycle window and resolves GitHub closing-keyword references to the issues
 * they closed. That is all — a qualifying issue is simply one closed via a
 * merged PR containing a recognized closing keyword. No label of any kind is
 * read or required: issue labels are informational only and play no role in
 * payout math.
 *
 * The window is one shared boundary for the whole org — a contributor who
 * shipped work in two repos this cycle gets one combined amount, not two
 * separate claims. Issue numbers are only unique *within* a repo, so an issue
 * is always resolved as the (owner, repo, issueNumber) triple.
 *
 * Every external call is wrapped with explicit error handling. API/network
 * failures abort the run (loud, via IngestError).
 */

export type Octokit = ReturnType<typeof getOctokit>;

export class IngestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'IngestError';
  }
}

export interface MergedPullRequest {
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  mergedAt: string; // ISO 8601
  body: string | null;
  /** GitHub's `updated_at` for the PR, when present (ISO 8601). */
  updatedAt: string | null;
  /**
   * Timestamp of a post-merge PR update, or null when none was observed.
   * GitHub's REST API exposes no separate body-edit timestamp, so an
   * `updated_at` later than `mergedAt` is recorded here and warned about as a
   * possible post-merge body edit that changed closing references.
   */
  bodyEditedAt: string | null;
}

/** One (PR, closing issue) pair that survived ingestion. */
export interface Contribution {
  owner: string;
  repo: string;
  prNumber: number;
  prAuthor: string;
  prTitle: string;
  issueNumber: number;
}

export interface IngestedCycle {
  contributions: Contribution[];
  mergedPrCount: number;
  warnings: string[];
}

/**
 * GitHub's closing-keyword set: close/closes/closed, fix/fixes/fixed,
 * resolve/resolves/resolved, followed by #<issue-number>. Issue references are
 * only ever matched inside the PR's own repo — cross-repo refs like
 * `owner/repo#123` are not (GitHub only auto-closes same-repo issues).
 */
const CLOSING_KEYWORD_RE = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\s+#(\d+)\b/gi;

export function extractClosingIssueRefs(body: string | null): number[] {
  if (body === null || body === '') return [];
  const refs = new Set<number>();
  CLOSING_KEYWORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLOSING_KEYWORD_RE.exec(body)) !== null) {
    refs.add(Number(match[1]));
  }
  return [...refs];
}

export async function findMergedPullRequests(
  octokit: Octokit,
  repos: RepoRef[],
  sinceIso: string,
): Promise<{ prs: MergedPullRequest[]; warnings: string[] }> {
  const prs: MergedPullRequest[] = [];
  const warnings: string[] = [];

  // The window is half-open — [since, now) — and the boundary is decided on
  // parsed epochs, never on the raw strings. `since` is operator-supplied and is
  // only validated through Date.parse, which accepts shapes (a "+02:00" offset,
  // a date-only value) that do not sort lexicographically alongside GitHub's
  // canonical `YYYY-MM-DDTHH:MM:SSZ` merged_at values. Comparing them as strings
  // silently drops in-window PRs, which understates totalIssuesClosed and so
  // overpays every contributor in the cycle.
  const sinceMs = Date.parse(sinceIso);
  if (Number.isNaN(sinceMs)) {
    throw new IngestError(
      `cycle window boundary is not a valid ISO 8601 timestamp: '${sinceIso}'`,
    );
  }

  for (const { owner, name: repo } of repos) {
    // GitHub's list endpoint cannot filter by merged_at, so narrow the crawl
    // by ordering: sort by updated_at descending and stop paging once a whole
    // page was last updated before the window. That is safe because merging
    // updates a PR, so merged_at <= updated_at — a PR merged inside the
    // window cannot appear on a page where every updated_at predates it. The
    // exact merged_at >= since filter below still decides inclusion.
    const results: Array<{
      number: number;
      title: string;
      body: string | null;
      merged_at: string | null;
      updated_at: string;
      user: { login: string } | null;
    }> = [];
    try {
      for (let page = 1; ; page++) {
        const { data } = await octokit.rest.pulls.list({
          owner,
          repo,
          state: 'closed',
          sort: 'updated',
          direction: 'desc',
          per_page: 100,
          page,
        });
        results.push(...data);
        if (data.length < 100) break;
        const pagePredatesWindow = data.every((pr) => {
          const updatedMs = Date.parse(pr.updated_at);
          return !Number.isNaN(updatedMs) && updatedMs < sinceMs;
        });
        if (pagePredatesWindow) break;
      }
    } catch (err) {
      throw new IngestError(
        `failed to list closed PRs for ${owner}/${repo}: ${describeError(err)}`,
        { cause: err },
      );
    }

    for (const pr of results) {
      if (pr.merged_at === null) continue; // closed without merging
      const mergedAtMs = Date.parse(pr.merged_at);
      if (Number.isNaN(mergedAtMs)) {
        warnings.push(
          `PR #${pr.number} in ${owner}/${repo} has an unparseable merged_at '${pr.merged_at}'; skipped`,
        );
        continue;
      }
      if (mergedAtMs < sinceMs) continue; // outside this cycle's window (half-open: the boundary is included)
      const author = pr.user?.login;
      if (author === undefined || author === '') {
        warnings.push(`PR #${pr.number} in ${owner}/${repo} has no author; skipped`);
        continue;
      }

      const updatedAt = pr.updated_at ?? null;
      let bodyEditedAt: string | null = null;
      if (updatedAt !== null) {
        const updatedAtMs = Date.parse(updatedAt);
        if (Number.isNaN(updatedAtMs)) {
          warnings.push(
            `PR #${pr.number} in ${owner}/${repo} has an unparseable updated_at '${updatedAt}'; ` +
              `post-merge edit detection skipped`,
          );
        } else if (updatedAtMs > mergedAtMs) {
          bodyEditedAt = updatedAt;
          warnings.push(
            `PR #${pr.number} in ${owner}/${repo} was updated after merge at ${updatedAt} ` +
              `(merged_at ${pr.merged_at}); its body may have been edited post-merge and changed ` +
              `closing references — verify before payout`,
          );
        }
      }

      prs.push({
        owner,
        repo,
        number: pr.number,
        title: pr.title,
        author,
        mergedAt: pr.merged_at,
        body: pr.body ?? null,
        updatedAt,
        bodyEditedAt,
      });
    }
  }

  // Deterministic merged-time order: cycle-level dedup credits the first
  // merged PR that closed an issue, so cross-repo iteration order must not
  // decide attribution. Tie-break on owner/repo/number for stability.
  prs.sort((a, b) => {
    const byTime = Date.parse(a.mergedAt) - Date.parse(b.mergedAt);
    if (byTime !== 0) return byTime;
    const ka = `${a.owner}/${a.repo}#${a.number}`;
    const kb = `${b.owner}/${b.repo}#${b.number}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { prs, warnings };
}

export async function ingestCycle(
  octokit: Octokit,
  repos: RepoRef[],
  sinceIso: string,
): Promise<IngestedCycle> {
  const { prs, warnings } = await findMergedPullRequests(octokit, repos, sinceIso);

  const contributions: Contribution[] = [];
  for (const pr of prs) {
    const refs = extractClosingIssueRefs(pr.body);
    for (const issueNumber of refs) {
      contributions.push({
        owner: pr.owner,
        repo: pr.repo,
        prNumber: pr.number,
        prAuthor: pr.author,
        prTitle: pr.title,
        issueNumber,
      });
    }
  }

  return { contributions, mergedPrCount: prs.length, warnings };
}