// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import type { TaskDay, TaskRecord } from '../api/types';
import type { FeedbackRecord } from '../feedback/FeedbackCenter';
import { isTaskActive } from './taskDisplay';

export type TimelineEntry =
  | { kind: 'notification'; id: string; at: number; source: 'session'; record: FeedbackRecord }
  | { kind: 'task'; id: string; at: number; source: 'task'; active: boolean; task: TaskRecord };

export type TimelineGroup =
  | { active: true; localDateKey: null; entries: TimelineEntry[] }
  | { active: false; localDateKey: string; entries: TimelineEntry[] };

function validTime(value: string | null | undefined, fallback: number): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? fallback : time;
}

/** Active work uses now; all valid terminal timestamps retain their UTC instant. */
export function taskTimelineTime(task: TaskRecord, now: number): number {
  if (isTaskActive(task)) return now;
  return validTime(task.finishedAt ?? task.startedAt ?? task.createdAt, now);
}

/** Display-group key in the runtime's current timezone; sorting still uses UTC instants. */
export function localDateKey(at: number): string {
  const date = new Date(at);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Combines in-memory, session-only notifications with task history persisted
 * by the backend in JSONL. This projection adds no frontend persistence layer.
 * Active tasks use now in a dedicated first group. Other entries retain their
 * valid UTC instants and display under descending local-date groups; only
 * invalid times fall back to now. Task ids can span paginated UTC log days, so
 * only the first snapshot for an id is included.
 */
export function buildTimeline(
  records: readonly FeedbackRecord[],
  days: readonly TaskDay[],
  now: number,
): TimelineGroup[] {
  const entries: TimelineEntry[] = [];
  const seenNotificationIds = new Set<string>();
  for (const record of records) {
    if (seenNotificationIds.has(record.id)) continue;
    seenNotificationIds.add(record.id);
    entries.push({
      kind: 'notification',
      id: record.id,
      at: validTime(record.createdAt, now),
      source: 'session',
      record,
    });
  }
  const seenTaskIds = new Set<string>();
  for (const day of days) {
    for (const task of day.tasks) {
      if (seenTaskIds.has(task.id)) continue;
      seenTaskIds.add(task.id);
      entries.push({
        kind: 'task',
        id: task.id,
        at: taskTimelineTime(task, now),
        source: 'task',
        active: isTaskActive(task),
        task,
      });
    }
  }

  entries.sort((left, right) => {
    const leftActive = left.kind === 'task' && left.active;
    const rightActive = right.kind === 'task' && right.active;
    if (leftActive !== rightActive) return leftActive ? -1 : 1;
    const byTime = right.at - left.at;
    if (byTime !== 0) return byTime;
    if (left.kind !== right.kind) return left.kind === 'task' ? -1 : 1;
    return left.id.localeCompare(right.id);
  });

  const activeEntries: TimelineEntry[] = [];
  const groups = new Map<string, TimelineEntry[]>();
  for (const entry of entries) {
    if (entry.kind === 'task' && entry.active) {
      activeEntries.push(entry);
      continue;
    }
    const date = localDateKey(entry.at);
    const group = groups.get(date) ?? [];
    group.push(entry);
    groups.set(date, group);
  }
  const dateGroups: TimelineGroup[] = [...groups.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, groupedEntries]) => ({ active: false, localDateKey: date, entries: groupedEntries }));
  return activeEntries.length > 0
    ? [{ active: true, localDateKey: null, entries: activeEntries }, ...dateGroups]
    : dateGroups;
}
