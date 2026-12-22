// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import type { TaskDay, TaskItemRecord, TaskRecord, TaskState, TasksPageResponse } from '../api/types';
import { useFeedback } from '../feedback/FeedbackCenter';
import { useTranslation } from '../i18n';
import { isTaskActive, taskResultKey } from '../tasks/taskDisplay';

const PAGE_SIZE_DAYS = 3;
const POLL_DELAY_MS = 1_000;
const FAILURE_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export interface TaskStoreValue {
  days: readonly TaskDay[];
  tasksById: ReadonlyMap<string, TaskRecord>;
  initialLoading: boolean;
  latestError: unknown | null;
  paginationError: unknown | null;
  refreshing: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  lastUpdatedAt: string | null;
  upsertCreatedTask: (task: TaskRecord) => void;
  refreshLatest: () => Promise<void>;
  loadMore: () => Promise<void>;
  retryLatest: () => Promise<void>;
  retryLoadMore: () => Promise<void>;
}

export interface TaskTransition {
  task: TaskRecord;
  from: TaskState;
  to: TaskState;
}

export interface MergeTaskSnapshotResult {
  accepted: boolean;
  task: TaskRecord;
  transition?: TaskTransition;
}

const TaskStoreContext = createContext<TaskStoreValue | null>(null);

function isIntegerCount(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function utcInstant(value: string | null): string | null {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(?:Z|\+00:00)$/);
  if (!match) return null;
  const millis = Date.parse(`${match[1]}Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 19) !== match[1]) return null;
  // Canonical fixed-width UTC instants compare exactly, including backend microseconds.
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

function itemKey(item: TaskItemRecord): string {
  return `${item.virtualPath}\u0000${item.algorithm}`;
}

function stateCanAdvance(from: TaskState, to: TaskState): boolean {
  if (from === to) return true;
  if (from === 'queued') return to === 'running' || to === 'succeeded' || to === 'failed';
  if (from === 'running') return to === 'succeeded' || to === 'failed';
  return false;
}

function hasValidShape(task: TaskRecord): boolean {
  if (!task.id || task.kind !== 'fingerprints'
    || !(['queued', 'running', 'succeeded', 'failed'] as const).includes(task.state)) return false;
  const createdAt = utcInstant(task.createdAt);
  if (createdAt === null || !isIntegerCount(task.total) || !isIntegerCount(task.completed)
    || !isIntegerCount(task.succeeded) || !isIntegerCount(task.failed)) return false;
  if (task.completed !== task.succeeded + task.failed || task.completed > task.total || task.items.length !== task.total) return false;

  const keys = new Set<string>();
  let itemSucceeded = 0;
  let itemFailed = 0;
  for (const item of task.items) {
    if (!(['queued', 'running', 'succeeded', 'failed'] as const).includes(item.state)) return false;
    const key = itemKey(item);
    if (keys.has(key)) return false;
    keys.add(key);
    if (item.state === 'succeeded') itemSucceeded += 1;
    if (item.state === 'failed') itemFailed += 1;
  }
  if (task.succeeded !== itemSucceeded || task.failed !== itemFailed) return false;

  const startedAt = utcInstant(task.startedAt);
  const finishedAt = utcInstant(task.finishedAt);
  if (task.state === 'queued') {
    if (task.startedAt !== null || task.finishedAt !== null || task.items.some((item) => item.state !== 'queued')) return false;
  } else if (task.state === 'running') {
    if (startedAt === null || task.finishedAt !== null) return false;
    if (task.items.some((item) => item.state === 'queued')) return false;
  } else {
    if (startedAt === null || finishedAt === null || task.completed !== task.total) return false;
    if (task.items.some((item) => item.state === 'queued' || item.state === 'running')) return false;
    if (task.state === 'succeeded' && (task.failed !== 0 || task.items.some((item) => item.state !== 'succeeded'))) return false;
  }
  if (startedAt !== null && startedAt < createdAt) return false;
  if (finishedAt !== null && (startedAt === null || finishedAt < startedAt)) return false;
  return true;
}

/** Validate an entire snapshot before replacing anything from the accepted baseline. */
export function mergeTaskSnapshot(current: TaskRecord | undefined, incoming: TaskRecord): MergeTaskSnapshotResult {
  if (!hasValidShape(incoming)) return { accepted: false, task: current ?? incoming };
  if (!current) return { accepted: true, task: incoming };
  if (current.id !== incoming.id || current.kind !== incoming.kind || utcInstant(current.createdAt) !== utcInstant(incoming.createdAt)
    || current.total !== incoming.total || !stateCanAdvance(current.state, incoming.state)) {
    return { accepted: false, task: current };
  }

  const currentItems = new Map<string, TaskItemRecord>();
  for (const item of current.items) currentItems.set(itemKey(item), item);
  if (currentItems.size !== incoming.items.length) return { accepted: false, task: current };
  for (const item of incoming.items) {
    const previous = currentItems.get(itemKey(item));
    if (!previous || !stateCanAdvance(previous.state, item.state)) return { accepted: false, task: current };
  }
  if (incoming.completed < current.completed || incoming.succeeded < current.succeeded || incoming.failed < current.failed) {
    return { accepted: false, task: current };
  }
  const currentStarted = utcInstant(current.startedAt);
  const incomingStarted = utcInstant(incoming.startedAt);
  const currentFinished = utcInstant(current.finishedAt);
  const incomingFinished = utcInstant(incoming.finishedAt);
  if (currentStarted !== null && (incomingStarted === null || incomingStarted < currentStarted)) return { accepted: false, task: current };
  if (currentFinished !== null && (incomingFinished === null || incomingFinished < currentFinished)) return { accepted: false, task: current };

  return current.state === incoming.state
    ? { accepted: true, task: incoming }
    : { accepted: true, task: incoming, transition: { task: incoming, from: current.state, to: incoming.state } };
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

function createdDay(task: TaskRecord): string {
  return task.createdAt.slice(0, 10);
}

function buildDays(tasks: ReadonlyMap<string, TaskRecord>, taskDays: ReadonlyMap<string, string>): TaskDay[] {
  const grouped = new Map<string, TaskRecord[]>();
  for (const task of tasks.values()) {
    const date = taskDays.get(task.id) ?? createdDay(task);
    const group = grouped.get(date) ?? [];
    group.push(task);
    grouped.set(date, group);
  }
  return [...grouped.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, dayTasks]) => ({
      date,
      tasks: dayTasks.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)),
    }));
}

type RequestKind = 'latest' | 'more';
interface ActiveRequest { id: number; kind: RequestKind; controller: AbortController }

export function TaskStoreProvider({ children }: { children: ReactNode }) {
  const { emit } = useFeedback();
  const { t } = useTranslation();
  const [tasksById, setTasksById] = useState<ReadonlyMap<string, TaskRecord>>(() => new Map());
  const [days, setDays] = useState<readonly TaskDay[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [latestError, setLatestError] = useState<unknown | null>(null);
  const [paginationError, setPaginationError] = useState<unknown | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);

  const mountedRef = useRef(false);
  const tasksRef = useRef<Map<string, TaskRecord>>(new Map());
  const publishedPhasesRef = useRef<Map<string, Set<TaskState>>>(new Map());
  const taskDaysRef = useRef<Map<string, string>>(new Map());
  const cursorRef = useRef<string | null>(null);
  const hasMoreRef = useRef(false);
  const paginationInitializedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failureCountRef = useRef(0);
  const identityRef = useRef(0);
  const requestRef = useRef<ActiveRequest | null>(null);
  const requestLatestRef = useRef<(source: 'initial' | 'manual' | 'poll') => Promise<void>>(async () => {});

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const hasActive = useCallback(() => [...tasksRef.current.values()].some(isTaskActive), []);

  const schedulePoll = useCallback((delay: number) => {
    clearTimer();
    if (!mountedRef.current || !hasActive()) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (requestRef.current) return;
      void requestLatestRef.current('poll');
    }, delay);
  }, [clearTimer, hasActive]);

  const publishTasks = useCallback(() => {
    const snapshot = new Map(tasksRef.current);
    setTasksById(snapshot);
    setDays(buildDays(snapshot, taskDaysRef.current));
  }, []);

  const transitionMessage = useCallback((task: TaskRecord) => (
    `${t('taskKindFingerprints')}: ${t(taskResultKey(task))} (${task.id})`
  ), [t]);

  const publishPhase = useCallback((task: TaskRecord, from: TaskState | null) => {
    const phases = publishedPhasesRef.current.get(task.id) ?? new Set<TaskState>();
    if (phases.has(task.state)) return;
    phases.add(task.state);
    publishedPhasesRef.current.set(task.id, phases);
    emit({ kind: 'task-transition', task, from, to: task.state, message: transitionMessage(task) });
  }, [emit, transitionMessage]);

  const commitPage = useCallback((page: TasksPageResponse) => {
    const transitions: TaskTransition[] = [];
    let changed = false;
    for (const day of page.days) {
      for (const incoming of day.tasks) {
        const result = mergeTaskSnapshot(tasksRef.current.get(incoming.id), incoming);
        if (!result.accepted) continue;
        const existed = tasksRef.current.has(incoming.id);
        tasksRef.current.set(incoming.id, result.task);
        if (!taskDaysRef.current.has(incoming.id)) taskDaysRef.current.set(incoming.id, day.date);
        changed = true;
        if (existed && result.transition) transitions.push(result.transition);
      }
    }
    if (changed) publishTasks();
    for (const transition of transitions) {
      publishPhase(transition.task, transition.from);
    }
  }, [publishPhase, publishTasks]);

  const beginRequest = useCallback((kind: RequestKind, supersede: boolean): ActiveRequest | null => {
    if (!mountedRef.current) return null;
    if (requestRef.current) {
      if (!supersede) return null;
      requestRef.current.controller.abort();
      identityRef.current += 1;
      requestRef.current = null;
      setLoadingMore(false);
      setRefreshing(false);
    }
    const request = { id: ++identityRef.current, kind, controller: new AbortController() };
    requestRef.current = request;
    return request;
  }, []);

  const isCurrent = useCallback((request: ActiveRequest) => (
    mountedRef.current && requestRef.current === request && identityRef.current === request.id
  ), []);

  const finishRequest = useCallback((request: ActiveRequest) => {
    if (!isCurrent(request)) return false;
    requestRef.current = null;
    return true;
  }, [isCurrent]);

  const requestLatest = useCallback(async (source: 'initial' | 'manual' | 'poll') => {
    const supersede = source === 'manual';
    if (source === 'manual') clearTimer();
    const request = beginRequest('latest', supersede);
    if (!request) return;
    let nextPollDelay: number | null = null;
    if (source === 'manual') setRefreshing(true);
    try {
      const page = await api.listTasks({ limitDays: PAGE_SIZE_DAYS }, request.controller.signal);
      if (!isCurrent(request)) return;
      commitPage(page);
      if (!paginationInitializedRef.current) {
        paginationInitializedRef.current = true;
        cursorRef.current = page.nextCursor;
        hasMoreRef.current = page.hasMore;
        setNextCursor(page.nextCursor);
        setHasMore(page.hasMore);
      }
      // Latest log days may no longer contain known active work. Refresh its
      // creation days serially under this same cancellable request, not the history cursor.
      const coveredDays = new Set(page.days.map((day) => day.date));
      const activeDays = [...new Set([...tasksRef.current.values()]
        .filter(isTaskActive).map(createdDay))].sort().reverse();
      for (const date of activeDays) {
        if (coveredDays.has(date)) continue;
        const nextDay = new Date(`${date}T00:00:00Z`);
        nextDay.setUTCDate(nextDay.getUTCDate() + 1);
        const activePage = await api.listTasks({ before: nextDay.toISOString().slice(0, 10), limitDays: 1 }, request.controller.signal);
        if (!isCurrent(request)) return;
        commitPage(activePage);
        for (const day of activePage.days) coveredDays.add(day.date);
      }
      failureCountRef.current = 0;
      setLatestError(null);
      setLastUpdatedAt(new Date().toISOString());
      nextPollDelay = POLL_DELAY_MS;
    } catch (error) {
      if (!isCurrent(request)) return;
      if (!isAbortError(error)) {
        setLatestError(error);
        const index = Math.min(failureCountRef.current, FAILURE_DELAYS_MS.length - 1);
        failureCountRef.current += 1;
        nextPollDelay = FAILURE_DELAYS_MS[index];
      }
    } finally {
      if (isCurrent(request)) {
        setInitialLoading(false);
        if (source === 'manual') setRefreshing(false);
        finishRequest(request);
        if (nextPollDelay !== null) schedulePoll(nextPollDelay);
      }
    }
  }, [beginRequest, clearTimer, commitPage, finishRequest, isCurrent, schedulePoll]);
  requestLatestRef.current = requestLatest;

  const refreshLatest = useCallback(() => requestLatest('manual'), [requestLatest]);

  const loadMore = useCallback(async () => {
    if (!hasMoreRef.current || !cursorRef.current) return;
    clearTimer();
    const request = beginRequest('more', false);
    if (!request) return;
    const requestedCursor = cursorRef.current;
    setLoadingMore(true);
    try {
      const page = await api.listTasks({ before: requestedCursor, limitDays: PAGE_SIZE_DAYS }, request.controller.signal);
      if (!isCurrent(request)) return;
      commitPage(page);
      cursorRef.current = page.nextCursor;
      hasMoreRef.current = page.hasMore;
      setNextCursor(page.nextCursor);
      setHasMore(page.hasMore);
      setPaginationError(null);
      setLastUpdatedAt(new Date().toISOString());
    } catch (error) {
      if (isCurrent(request) && !isAbortError(error)) setPaginationError(error);
    } finally {
      if (finishRequest(request)) {
        setLoadingMore(false);
        schedulePoll(POLL_DELAY_MS);
      }
    }
  }, [beginRequest, clearTimer, commitPage, finishRequest, isCurrent, schedulePoll]);

  const retryLatest = useCallback(() => refreshLatest(), [refreshLatest]);
  const retryLoadMore = useCallback(() => loadMore(), [loadMore]);

  const upsertCreatedTask = useCallback((incoming: TaskRecord) => {
    if (incoming.state !== 'queued' || !hasValidShape(incoming)) return;
    const current = tasksRef.current.get(incoming.id);
    // A late POST proves creation even if GET already observed a later phase.
    // Validate that the stored snapshot can follow this queued response, never regress it.
    if (current && !mergeTaskSnapshot(incoming, current).accepted) return;
    if (!current) {
      tasksRef.current.set(incoming.id, incoming);
      taskDaysRef.current.set(incoming.id, createdDay(incoming));
      publishTasks();
    }
    publishPhase(incoming, null);
    if (current && current.state !== 'queued') publishPhase(current, 'queued');
    failureCountRef.current = 0;
    schedulePoll(POLL_DELAY_MS);
  }, [publishPhase, publishTasks, schedulePoll]);

  useEffect(() => {
    mountedRef.current = true;
    void requestLatestRef.current('initial');
    return () => {
      mountedRef.current = false;
      clearTimer();
      requestRef.current?.controller.abort();
      requestRef.current = null;
      identityRef.current += 1;
    };
  }, [clearTimer]);

  const value = useMemo<TaskStoreValue>(() => ({
    days, tasksById, initialLoading, latestError, paginationError, refreshing, loadingMore,
    hasMore, nextCursor, lastUpdatedAt, upsertCreatedTask, refreshLatest, loadMore, retryLatest, retryLoadMore,
  }), [days, tasksById, initialLoading, latestError, paginationError, refreshing, loadingMore,
    hasMore, nextCursor, lastUpdatedAt, upsertCreatedTask, refreshLatest, loadMore, retryLatest, retryLoadMore]);

  return <TaskStoreContext.Provider value={value}>{children}</TaskStoreContext.Provider>;
}

export function useTaskStore(): TaskStoreValue {
  const value = useContext(TaskStoreContext);
  if (!value) throw new Error('useTaskStore must be used inside TaskStoreProvider');
  return value;
}
