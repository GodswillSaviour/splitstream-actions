import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Malware protection scanner.
 *
 * Static, dependency-free scan of repository files for common malicious
 * patterns: leaked credentials, obfuscated code execution, download-and-run
 * shell payloads, reverse shells, cryptominers, remote code loading, and
 * Unicode bidi-control characters used to hide code. Findings carry a
 * severity; callers decide the policy (the Action fails on high/critical).
 */

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface Finding {
  file: string;
  line: number;
  rule: string;
  severity: Severity;
  message: string;
  snippet: string;
}

export interface ScanRule {
  id: string;
  severity: Severity;
  message: string;
  pattern: RegExp;
}

export interface ScanOptions {
  /** Extra path substrings (relative, '/'-normalized) to skip. */
  ignore?: string[];
  /** Maximum file size to read, in bytes. Default 2 MiB. */
  maxFileBytes?: number;
  /**
   * Maximum line length (chars) fed to the regex rules. Longer lines are
   * matched only up to this bound and reported with a `scan-limit` finding,
   * so pathological inputs cannot make matching unbounded. Default 10,000.
   */
  maxLineLength?: number;
  /**
   * Per-file time budget in milliseconds, checked between lines. When it is
   * exceeded the rest of the file is skipped and reported with a
   * `scan-timeout` finding. JavaScript regexes cannot be interrupted
   * mid-match, so this bounds total work per file rather than any single
   * match; the line-length cap bounds each match's input. Default 1,000.
   */
  maxScanMsPerFile?: number;
  /** Clock override for tests. Defaults to Date.now. */
  now?: () => number;
}

const DEFAULT_IGNORE = [
  '.git/',
  'node_modules/',
  'dist/',
  'target/',
  'src/scanner.ts',
  'test/scanner.test.ts',
  'test/fixtures/',
];

export const SCAN_RULES: ScanRule[] = [
  {
    id: 'private-key',
    severity: 'critical',
    message: 'Embedded private key block',
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    id: 'stellar-secret-key',
    severity: 'critical',
    message: 'Hardcoded Stellar secret key (S... strkey)',
    pattern: /\bS[A-Z2-7]{55}\b/,
  },
  {
    id: 'github-token',
    severity: 'high',
    message: 'Hardcoded GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    id: 'aws-access-key',
    severity: 'high',
    message: 'Hardcoded AWS access key id',
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: 'slack-token',
    severity: 'high',
    message: 'Hardcoded Slack token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    id: 'obfuscated-eval',
    severity: 'high',
    message: 'eval() over decoded or unescaped input',
    pattern: /\beval\s*\(\s*(?:atob|Buffer\.from|unescape|decodeURIComponent)\b/,
  },
  {
    id: 'new-function',
    severity: 'medium',
    message: 'Dynamic code construction with new Function()',
    pattern: /\bnew\s+Function\s*\(/,
  },
  {
    id: 'download-and-run',
    severity: 'critical',
    message: 'Downloaded content piped directly to a shell',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh)\b/,
  },
  {
    id: 'base64-to-shell',
    severity: 'high',
    message: 'Base64-decoded payload piped to a shell',
    pattern: /\bbase64\s+(?:-d|--decode)[^\n|]*\|\s*(?:sh|bash|zsh)\b/,
  },
  {
    id: 'reverse-shell',
    severity: 'critical',
    message: 'Reverse shell indicator',
    pattern: /\/dev\/tcp\/|\bnc\s+-e\s+|\bbash\s+-i\s+>&/,
  },
  {
    id: 'crypto-miner',
    severity: 'high',
    message: 'Cryptominer indicator',
    pattern: /stratum\+tcp:\/\/|\bxmrig\b|\bcoinhive\b|\bcryptonight\b/i,
  },
  {
    id: 'remote-require',
    severity: 'high',
    message: 'Code loaded at runtime from a remote URL',
    pattern: /\b(?:require|import)\s*\(\s*['"]https?:\/\//,
  },
  {
    id: 'bidi-control',
    severity: 'medium',
    message: 'Unicode bidirectional control character can hide code',
    pattern: /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/,
  },
  {
    id: 'hardcoded-secret',
    severity: 'medium',
    message: 'Hardcoded secret-looking assignment',
    pattern: /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*['"][^'"]{8,}['"]/i,
  },
];

function snippetOf(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
}

/**
 * Scans one text payload and returns every rule match.
 *
 * Matching is bounded (see ScanOptions): each line is truncated to
 * `maxLineLength` before the rules run, and a per-file deadline is checked
 * between lines. Hitting either bound produces a low-severity finding
 * (`scan-limit` / `scan-timeout`) so unscanned content is reported, never
 * silently treated as clean.
 */
export function scanText(file: string, content: string, options: ScanOptions = {}): Finding[] {
  const maxLineLength = options.maxLineLength ?? 10_000;
  const maxScanMs = options.maxScanMsPerFile ?? 1_000;
  const now = options.now ?? Date.now;
  const deadline = now() + maxScanMs;
  const findings: Finding[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.length === 0) continue;
    if (now() > deadline) {
      findings.push({
        file,
        line: i + 1,
        rule: 'scan-timeout',
        severity: 'low',
        message: `Per-file scan budget of ${maxScanMs}ms exceeded; remaining lines not scanned`,
        snippet: snippetOf(rawLine),
      });
      break;
    }
    let line = rawLine;
    if (rawLine.length > maxLineLength) {
      line = rawLine.slice(0, maxLineLength);
      findings.push({
        file,
        line: i + 1,
        rule: 'scan-limit',
        severity: 'low',
        message: `Line exceeds ${maxLineLength} chars; only the first ${maxLineLength} were scanned`,
        snippet: snippetOf(rawLine),
      });
    }
    for (const rule of SCAN_RULES) {
      rule.pattern.lastIndex = 0;
      if (!rule.pattern.test(line)) continue;
      findings.push({
        file,
        line: i + 1,
        rule: rule.id,
        severity: rule.severity,
        message: rule.message,
        snippet: snippetOf(line),
      });
    }
  }
  return findings;
}

function isIgnored(relPath: string, ignores: string[]): boolean {
  const normalized = relPath.split('\\').join('/');
  return ignores.some((entry) => normalized === entry || normalized.startsWith(entry) || normalized.includes(entry));
}

/**
 * Recursively scans a directory tree for malware indicators.
 * Skips binaries, symlinks, and ignored paths. Never follows symlinks.
 */
export function scanDirectory(rootDir: string, options: ScanOptions = {}): Finding[] {
  const ignores = [...DEFAULT_IGNORE, ...(options.ignore ?? [])];
  const maxBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
  const findings: Finding[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(rootDir, full);
      if (isIgnored(rel, ignores)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = lstatSync(full);
      if (stat.size > maxBytes) continue;
      const content = readFileSync(full, 'utf8');
      if (content.includes('\u0000')) continue; // binary
      findings.push(...scanText(rel.split('\\').join('/'), content, options));
    }
  };

  walk(rootDir);
  return findings;
}

export function isBlocking(finding: Finding): boolean {
  return finding.severity === 'high' || finding.severity === 'critical';
}

export function formatFinding(finding: Finding): string {
  return `${finding.file}:${finding.line} [${finding.severity}] ${finding.rule}: ${finding.message}`;
}

/** Escapes a value for safe inclusion in a markdown table cell. */
function escapeTableCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Renders findings as a short markdown table for the Action job summary
 * (`core.summary`), so reviewers see them on the run page. Rows are capped;
 * any overflow is reported as a count, never silently dropped.
 */
export function renderFindingsSummaryMarkdown(findings: Finding[], maxRows = 50): string {
  const lines: string[] = ['## Malware scan findings', ''];
  if (findings.length === 0) {
    lines.push('No findings.');
    return lines.join('\n');
  }
  const blocking = findings.filter(isBlocking).length;
  lines.push(
    `${findings.length} finding(s), ${blocking} blocking (high/critical).`,
    '',
    '| File | Line | Severity | Rule | Message |',
    '| --- | ---: | --- | --- | --- |',
  );
  for (const finding of findings.slice(0, maxRows)) {
    lines.push(
      `| ${escapeTableCell(finding.file)} | ${finding.line} | ${finding.severity} | ` +
        `${escapeTableCell(finding.rule)} | ${escapeTableCell(finding.message)} |`,
    );
  }
  if (findings.length > maxRows) {
    lines.push('', `…and ${findings.length - maxRows} more finding(s) not shown.`);
  }
  return lines.join('\n');
}
