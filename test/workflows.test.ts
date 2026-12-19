import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const cronRanges = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;

function isValidCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== cronRanges.length) return false;

  return fields.every((field, index) => {
    const [minimum, maximum] = cronRanges[index]!;
    return field.split(',').every((part) => {
      const match = /^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(part);
      if (!match || (match[2] !== undefined && Number(match[2]) < 1)) return false;

      if (match[1] === '*') return true;
      const bounds = match[1]!.split('-').map(Number);
      if (
        bounds.some((bound) => !Number.isInteger(bound) || bound < minimum || bound > maximum) ||
        bounds.length > 2
      ) {
        return false;
      }
      return bounds.length === 1 || bounds[0]! <= bounds[1]!;
    });
  });
}

describe('workflow configuration', () => {
  it('uses a valid cron expression for the weekly cycle schedule', () => {
    const workflow = parse(readFileSync('.github/workflows/cycle-close.yml', 'utf8')) as {
      on: { schedule: Array<{ cron: string }> };
    };
    const schedules = workflow.on.schedule;

    expect(schedules.length).toBeGreaterThan(0);
    for (const { cron } of schedules) {
      expect(isValidCron(cron), `Invalid schedule cron: ${cron}`).toBe(true);
    }
  });

  it('rejects malformed or out-of-range cron fields', () => {
    expect(isValidCron('0 0 * * 8')).toBe(false);
    expect(isValidCron('0 0 * *')).toBe(false);
    expect(isValidCron('*/0 * * * *')).toBe(false);
    expect(isValidCron('0 0 1--2 * *')).toBe(false);
  });
});
