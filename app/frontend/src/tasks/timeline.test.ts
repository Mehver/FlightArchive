// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { describe, expect, it } from 'vitest';
import type { TaskDay, TaskRecord } from '../api/types';
import type { FeedbackRecord } from '../feedback/FeedbackCenter';
import { buildTimeline } from './timeline';

const now = new Date(2026, 8, 24, 12).getTime();

function notification(id: string, createdAt: string): FeedbackRecord {
  return { id, createdAt, message: id, state: 'succeeded', source: 'session' };
}

function task(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    kind: 'fingerprints',
    state: 'succeeded',
    createdAt: '2026-09-24T08:00:00.000Z',
    startedAt: '2026-09-24T08:01:00.000Z',
    finishedAt: '2026-09-24T08:02:00.000Z',
    total: 1,
    completed: 1,
    succeeded: 1,
    failed: 0,
    items: [],
    ...overrides,
  };
}

function entries(records: FeedbackRecord[], days: TaskDay[]) {
  return buildTimeline(records, days, now).flatMap((group) => group.entries);
}

describe('buildTimeline', () => {
  it('mixes same-day notifications and tasks by activity time', () => {
    const result = entries(
      [notification('notice', '2026-09-24T09:00:00.000Z')],
      [{ date: '2026-09-24', tasks: [task('finished', { finishedAt: '2026-09-24T10:00:00.000Z' })] }],
    );
    expect(result.map((entry) => entry.id)).toEqual(['finished', 'notice']);
  });

  it('keeps active tasks at the current time ahead of later terminal activity', () => {
    const result = entries(
      [notification('notice', '2026-09-24T11:00:00.000Z')],
      [{ date: '2026-09-24', tasks: [task('running', { state: 'running', finishedAt: null })] }],
    );
    expect(result.map((entry) => entry.id)).toEqual(['running', 'notice']);
    expect(result[0]?.at).toBe(now);
  });

  it('keeps active work in the first group while preserving future terminal and session instants', () => {
    const boundaryNow = new Date(2026, 8, 24, 23, 59, 59).getTime();
    const result = buildTimeline(
      [notification('future-notice', new Date(boundaryNow + 2_000).toISOString())],
      [{ date: '2026-09-24', tasks: [
        task('future-terminal', { finishedAt: new Date(boundaryNow + 1_000).toISOString() }),
        task('running', { state: 'running', finishedAt: null }),
      ] }],
      boundaryNow,
    );

    expect(result.map((group) => ({ active: group.active, date: group.localDateKey }))).toEqual([
      { active: true, date: null },
      { active: false, date: '2026-09-25' },
    ]);
    expect(result[0]?.entries.map((entry) => entry.id)).toEqual(['running']);
    expect(result[1]?.entries.map((entry) => entry.id)).toEqual(['future-notice', 'future-terminal']);
    expect(result[0]?.entries[0]?.at).toBe(boundaryNow);
    expect(result[1]?.entries.map((entry) => entry.at)).toEqual([boundaryNow + 2_000, boundaryNow + 1_000]);
  });

  it('falls back to now only for invalid notification and terminal times', () => {
    const result = buildTimeline(
      [notification('invalid-notice', 'not-an-instant')],
      [{ date: '2026-09-24', tasks: [task('invalid-terminal', { finishedAt: 'not-an-instant' })] }],
      now,
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ active: false, localDateKey: '2026-09-24' });
    expect(result[0]?.entries.map((entry) => [entry.id, entry.at])).toEqual([
      ['invalid-terminal', now],
      ['invalid-notice', now],
    ]);
  });

  it('uses finishedAt over startedAt and createdAt for terminal tasks', () => {
    const result = entries([], [{
      date: '2026-09-24',
      tasks: [task('completed', {
        createdAt: '2026-09-22T08:00:00.000Z',
        startedAt: '2026-09-23T08:00:00.000Z',
        finishedAt: '2026-09-24T08:00:00.000Z',
      })],
    }]);
    expect(result[0]?.at).toBe(Date.parse('2026-09-24T08:00:00.000Z'));
  });

  it('groups local dates in descending order', () => {
    const result = buildTimeline(
      [notification('older-notice', '2026-09-22T08:00:00.000Z')],
      [{ date: '2026-09-23', tasks: [task('middle', { finishedAt: '2026-09-23T08:00:00.000Z' })] }],
      now,
    );
    expect(result.map((group) => ({ active: group.active, date: group.localDateKey }))).toEqual([
      { active: false, date: '2026-09-23' },
      { active: false, date: '2026-09-22' },
    ]);
  });

  it('groups UTC input instants on both sides of local midnight by local date', () => {
    const result = buildTimeline(
      [
        notification('before-midnight', new Date(2026, 8, 24, 23, 59, 59, 999).toISOString()),
        notification('after-midnight', new Date(2026, 8, 25, 0, 0, 0).toISOString()),
      ],
      [],
      Date.parse('2026-09-26T00:00:00.000Z'),
    );
    expect(result.map((group) => group.localDateKey)).toEqual(['2026-09-25', '2026-09-24']);
    expect(result.map((group) => group.entries.map((entry) => entry.id))).toEqual([
      ['after-midnight'], ['before-midnight'],
    ]);
  });

  it('de-duplicates task ids across log days', () => {
    const duplicate = task('same-task');
    const result = entries([], [
      { date: '2026-09-24', tasks: [duplicate] },
      { date: '2026-09-23', tasks: [duplicate] },
    ]);
    expect(result).toHaveLength(1);
  });

  it('de-duplicates notification ids within the session stream', () => {
    const duplicate = notification('same-notification', '2026-09-24T09:00:00.000Z');
    expect(entries([duplicate, duplicate], [])).toHaveLength(1);
  });

  it('breaks equal times with tasks first and ids in stable order', () => {
    const sameTime = '2026-09-24T10:00:00.000Z';
    const result = entries(
      [notification('notice-b', sameTime), notification('notice-a', sameTime)],
      [{ date: '2026-09-24', tasks: [
        task('task-b', { finishedAt: sameTime }),
        task('task-a', { finishedAt: sameTime }),
      ] }],
    );
    expect(result.map((entry) => entry.id)).toEqual(['task-a', 'task-b', 'notice-a', 'notice-b']);
  });
});
