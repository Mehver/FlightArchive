// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useMemo } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import type { TaskRecord, TasksPageResponse } from '../api/types';
import { FeedbackProvider, useFeedback } from '../feedback/FeedbackCenter';
import { LanguageProvider } from '../i18n';
import { TaskStoreProvider, mergeTaskSnapshot, useTaskStore } from './TaskStore';
import snapshots from '../../../test-fixtures/task-snapshots.json';

const real = snapshots as Record<keyof typeof snapshots, TaskRecord>;

const CREATED = '2026-09-24T10:00:00.000Z';
const STARTED = '2026-09-24T10:00:01.000Z';
const FINISHED = '2026-09-24T10:00:02.000Z';

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  const state = overrides.state ?? 'queued';
  const items = overrides.items ?? [{
    virtualPath: 'one.png', algorithm: 'sha256' as const, state,
    code: state === 'failed' ? 'failed' : null, message: null,
  }];
  const succeeded = items.filter((item) => item.state === 'succeeded').length;
  const failed = items.filter((item) => item.state === 'failed').length;
  return {
    id: 'task-1', kind: 'fingerprints', state, createdAt: CREATED,
    startedAt: state === 'queued' ? null : STARTED,
    finishedAt: state === 'succeeded' || state === 'failed' ? FINISHED : null,
    total: items.length, completed: succeeded + failed, succeeded, failed, items,
    ...overrides,
  };
}

function page(tasks: TaskRecord[], extra: Partial<TasksPageResponse> = {}): TasksPageResponse {
  return { days: [{ date: '2026-09-24', tasks }], nextCursor: null, hasMore: false, ...extra };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function Inspector({ createdTask = real.queued }: { createdTask?: TaskRecord }) {
  const store = useTaskStore();
  const feedback = useFeedback();
  const tasks = useMemo(() => [...store.tasksById.values()], [store.tasksById]);
  return <>
    <button onClick={() => store.upsertCreatedTask(task())}>upsert</button>
    <button onClick={() => store.upsertCreatedTask(createdTask)}>post fixture</button>
    <button onClick={() => store.upsertCreatedTask({ ...createdTask, id: 'other-task' })}>post other fixture</button>
    <button onClick={() => void store.refreshLatest()}>refresh</button>
    <button onClick={() => void store.loadMore()}>more</button>
    <button onClick={() => void store.retryLatest()}>retry latest</button>
    <button onClick={() => void store.retryLoadMore()}>retry more</button>
    <output data-testid="store">{JSON.stringify({
      tasks, initialLoading: store.initialLoading, latestError: String(store.latestError ?? ''),
      paginationError: String(store.paginationError ?? ''), refreshing: store.refreshing,
      loadingMore: store.loadingMore, hasMore: store.hasMore, nextCursor: store.nextCursor,
    })}</output>
    <output data-testid="unread">{String(feedback.unread)}</output>
    <output data-testid="feedback">{JSON.stringify(feedback.records)}</output>
  </>;
}

function mount(strict = false, createdTask = real.queued) {
  const tree = <LanguageProvider><FeedbackProvider><TaskStoreProvider><Inspector createdTask={createdTask} /></TaskStoreProvider></FeedbackProvider></LanguageProvider>;
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

function state() {
  return JSON.parse(screen.getByTestId('store').textContent ?? '{}') as {
    tasks: TaskRecord[]; initialLoading: boolean; latestError: string; paginationError: string;
    refreshing: boolean; loadingMore: boolean; hasMore: boolean; nextCursor: string | null;
  };
}

describe('TaskStoreProvider', () => {
  beforeEach(() => { vi.spyOn(api, 'listTasks'); });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each([false, true].flatMap((strict) => (['queued', 'running', 'succeeded', 'interrupted'] as const).map((key) => ({ strict, key }))))(
    'publishes late POST creation and only the observed GET phase ($key, StrictMode=$strict) once', async ({ strict, key }) => {
      const initial = deferred<TasksPageResponse>();
      const stale = deferred<TasksPageResponse>();
      const observed = { ...real[key], id: real.queued.id };
      if (strict) vi.mocked(api.listTasks).mockReturnValueOnce(stale.promise);
      vi.mocked(api.listTasks).mockReturnValueOnce(initial.promise).mockResolvedValue(page([real.queued]));
      mount(strict);
      await act(async () => { initial.resolve(page([observed])); });
      expect(state().tasks).toEqual([observed]);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('unread').textContent).toBe('false');

      fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
      fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
      expect(state().tasks).toEqual([observed]);
      expect(screen.getByRole('alert').textContent).toContain('Queued');
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      if (key !== 'queued') {
        expect(screen.getByRole('alert').textContent).toContain(key === 'interrupted' ? 'Result Unconfirmed' : key === 'running' ? 'Running' : 'Succeeded');
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      }
      expect(screen.queryByRole('alert')).toBeNull();
      await act(async () => { stale.resolve(page([real.queued])); });
      fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
      await waitFor(() => expect(state().refreshing).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
      expect(state().tasks).toEqual([observed]);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(JSON.parse(screen.getByTestId('feedback').textContent ?? '[]')).toEqual([]);
    },
  );

  it('does not replay an observed phase already notified before the late POST response', async () => {
    const running = { ...real.running, id: real.queued.id };
    const terminal = { ...real.interrupted, id: real.queued.id };
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([running])).mockResolvedValue(page([terminal]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks).toEqual([terminal]));
    expect(screen.getByRole('alert').textContent).toContain('Result Unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(screen.getByRole('alert').textContent).toContain('Queued');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(state().tasks).toEqual([terminal]);
  });

  it('tracks late creation and observed phase publication by task id, not matching text or timestamps', async () => {
    const first = { ...real.succeeded, id: real.queued.id };
    const second = { ...first, id: 'other-task' };
    vi.mocked(api.listTasks).mockResolvedValue(page([first, second]));
    mount(true);
    await waitFor(() => expect(state().initialLoading).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    fireEvent.click(screen.getByRole('button', { name: 'post other fixture' }));
    for (const id of [first.id, second.id]) {
      for (const phase of ['Queued', 'Succeeded']) {
        expect(screen.getByRole('alert').textContent).toContain(`${phase} (${id})`);
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      }
    }
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    fireEvent.click(screen.getByRole('button', { name: 'post other fixture' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(state().tasks).toEqual([first, second]);
  });

  it('continues observing transitions after GET queued then late POST without repeating creation or phases', async () => {
    const running = { ...real.running, id: real.queued.id };
    const terminal = { ...real.succeeded, id: real.queued.id };
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([real.queued]))
      .mockResolvedValueOnce(page([running])).mockResolvedValue(page([terminal]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(screen.getByRole('alert').textContent).toContain('Queued');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    for (const snapshot of [running, terminal]) {
      fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
      await waitFor(() => expect(state().tasks).toEqual([snapshot]));
      fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
      expect(screen.getByRole('alert').textContent).toContain(snapshot.state === 'running' ? 'Running' : 'Succeeded');
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it.each([
    { label: 'invalid count', patch: { completed: 1 } },
    { label: 'invalid UTC time', patch: { createdAt: '2026-02-30T12:00:00.000000+00:00' } },
    { label: 'creation instant conflict', patch: { createdAt: '2026-09-24T12:00:00.000001+00:00' } },
    { label: 'kind conflict', patch: { kind: 'other' } },
    { label: 'item key conflict', patch: { items: [{ ...real.queued.items[0], virtualPath: 'other.png' }] } },
    { label: 'algorithm conflict', patch: { items: [{ ...real.queued.items[0], algorithm: 'sha256' }] } },
    { label: 'total conflict', patch: { total: 2, items: [real.queued.items[0], { ...real.queued.items[0], virtualPath: 'other.png' }] } },
    { label: 'non-queued response', patch: real.running },
  ])('does not claim or publish an invalid late POST: $label', async ({ patch }) => {
    const observed = { ...real.succeeded, id: real.queued.id };
    const incoming = { ...real.queued, ...patch, id: real.queued.id } as TaskRecord;
    vi.mocked(api.listTasks).mockResolvedValue(page([observed]));
    const view = mount(false, incoming);
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(state().tasks).toEqual([observed]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('unread').textContent).toBe('false');
    // A rejected response must not consume this task's local creation lifecycle.
    view.rerender(<LanguageProvider><FeedbackProvider><TaskStoreProvider><Inspector /></TaskStoreProvider></FeedbackProvider></LanguageProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(screen.getByRole('alert').textContent).toContain('Queued');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain('Succeeded');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(state().tasks).toEqual([observed]);
  });

  it('claims equivalent UTC identity from a late POST without replacing the hydrated snapshot', async () => {
    const observed = { ...real.interrupted, id: real.queued.id };
    vi.mocked(api.listTasks).mockResolvedValue(page([observed]));
    mount(false, { ...real.queued, createdAt: real.queued.createdAt.replace('+00:00', 'Z') });
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(screen.getByRole('alert').textContent).toContain('Queued');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain('Result Unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(state().tasks).toEqual([observed]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['running', 'succeeded', 'interrupted'] as const)('observes POST during initial GET then %s exactly once under StrictMode', async (key) => {
    const stale = deferred<TasksPageResponse>();
    const initial = deferred<TasksPageResponse>();
    const next = { ...real[key], id: real.queued.id };
    vi.mocked(api.listTasks).mockReturnValueOnce(stale.promise).mockReturnValueOnce(initial.promise).mockResolvedValue(page([next]));
    mount(true);
    fireEvent.click(screen.getByRole('button', { name: 'post fixture' }));
    expect(state().tasks).toEqual([real.queued]);
    await act(async () => { initial.resolve(page([next, real.failed])); });
    expect(state().tasks.find((entry) => entry.id === next.id)).toEqual(next);
    expect(screen.getByRole('alert').textContent).toContain('Queued');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain(key === 'interrupted' ? 'Result Unconfirmed' : key === 'running' ? 'Running' : 'Succeeded');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => { stale.resolve(page([real.queued])); });
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().refreshing).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(JSON.parse(screen.getByTestId('feedback').textContent ?? '[]')).toEqual([]);
  });

  it('hydrates all real backend snapshots without replaying notifications', async () => {
    vi.mocked(api.listTasks).mockResolvedValue(page(Object.values(real)));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    expect(state().tasks).toEqual(Object.values(real));
    expect(JSON.parse(screen.getByTestId('feedback').textContent ?? '[]')).toEqual([]);
  });

  it('cancels a targeted active-day read under the latest request identity and ignores stale success', async () => {
    const targeted = deferred<TasksPageResponse>();
    const empty: TasksPageResponse = { days: [], nextCursor: null, hasMore: false };
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([real.running]))
      .mockResolvedValueOnce(empty).mockReturnValueOnce(targeted.promise)
      .mockResolvedValueOnce(page([{ ...real.interrupted, id: real.running.id }]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(api.listTasks).toHaveBeenCalledTimes(3));
    const signal = vi.mocked(api.listTasks).mock.calls[2]?.[1];
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('failed'));
    expect(signal?.aborted).toBe(true);
    await act(async () => { targeted.resolve(page([{ ...real.succeeded, id: real.running.id }])); });
    expect(state().tasks[0]?.state).toBe('failed');
    expect(screen.getByRole('alert').textContent).toContain('Result Unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps active work and retries after a missing targeted log day without inventing failure', async () => {
    vi.useFakeTimers();
    const empty: TasksPageResponse = { days: [], nextCursor: null, hasMore: false };
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([real.running])).mockResolvedValue(empty);
    mount();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.listTasks).toHaveBeenCalledTimes(3);
    expect(state().tasks).toEqual([real.running]);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.listTasks).toHaveBeenCalledTimes(5);
    expect(state().tasks).toEqual([real.running]);
  });

  it('refreshes an active creation day displaced by three newer log days once without advancing pagination', async () => {
    vi.useFakeTimers();
    const old = { ...real.running, id: 'old' };
    const other = { ...old, id: 'other' };
    const latest: TasksPageResponse = { days: ['2026-09-27', '2026-09-26', '2026-09-25'].map((date) => ({ date, tasks: [] })), hasMore: true, nextCursor: '2026-09-25' };
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([old, other], { hasMore: true, nextCursor: 'original' }))
      .mockResolvedValueOnce(latest)
      .mockResolvedValueOnce(page([{ ...real.succeeded, id: 'old' }, { ...real.interrupted, id: 'other' }]));
    mount();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.listTasks).toHaveBeenCalledTimes(3);
    expect(api.listTasks).toHaveBeenNthCalledWith(3, { before: '2026-09-25', limitDays: 1 }, expect.any(AbortSignal));
    expect(state().tasks.map((entry) => entry.state)).toEqual(['succeeded', 'failed']);
    expect(state().nextCursor).toBe('original');
    expect(screen.getByRole('alert').textContent).toContain('Succeeded');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain('Result Unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(3);
  });

  it('hydrates three UTC days without feedback, then emits only state transitions', async () => {
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockResolvedValueOnce(page([task({ state: 'running' })]))
      .mockResolvedValueOnce(page([task({ state: 'running', items: [{ virtualPath: 'one.png', algorithm: 'sha256', state: 'succeeded', code: null, message: null }], completed: 1, succeeded: 1 })]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    expect(api.listTasks).toHaveBeenNthCalledWith(1, { limitDays: 3 }, expect.any(AbortSignal));
    expect(screen.getByTestId('unread').textContent).toBe('false');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('running'));
    expect(screen.getByRole('alert').textContent).toMatch(/Fingerprints.*Running/i);
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.completed).toBe(1));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('upserts a created task as one card and emits queued exactly once', async () => {
    vi.mocked(api.listTasks).mockResolvedValue(page([]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'upsert' }));
    fireEvent.click(screen.getByRole('button', { name: 'upsert' }));
    await waitFor(() => expect(state().tasks).toHaveLength(1));
    expect(screen.getByTestId('unread').textContent).toBe('true');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('keeps retry in hydrate mode until the first latest success', async () => {
    vi.mocked(api.listTasks).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page([task({ state: 'succeeded' })]));
    mount();
    await waitFor(() => expect(state().latestError).toContain('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'retry latest' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('succeeded'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('unread').textContent).toBe('false');
  });

  it('polls active tasks serially, backs off, resets after success, and stops at terminal', async () => {
    vi.useFakeTimers();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockRejectedValueOnce(new Error('one'))
      .mockRejectedValueOnce(new Error('two'))
      .mockResolvedValueOnce(page([task({ state: 'running' })]))
      .mockResolvedValueOnce(page([task({ state: 'succeeded' })]));
    mount();
    await act(async () => {});
    expect(api.listTasks).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(api.listTasks).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.listTasks).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.listTasks).toHaveBeenCalledTimes(5);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(5);
  });

  it('caps polling failure backoff at 30 seconds and keeps it capped', async () => {
    vi.useFakeTimers();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockRejectedValue(new Error('offline'));
    mount();
    await act(async () => {});

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
    }
    expect(api.listTasks).toHaveBeenCalledTimes(7);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(api.listTasks).toHaveBeenCalledTimes(7);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(api.listTasks).toHaveBeenCalledTimes(8);
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
    expect(api.listTasks).toHaveBeenCalledTimes(8);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(api.listTasks).toHaveBeenCalledTimes(9);
  });

  it('does not start another poll while an unresolved poll is in flight', async () => {
    vi.useFakeTimers();
    const polling = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockReturnValueOnce(polling.promise);
    mount();
    await act(async () => {});
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);
    await act(async () => { polling.resolve(page([task({ state: 'succeeded' })])); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);
  });

  it('does not let polling preempt an in-flight refresh or load-more request', async () => {
    vi.useFakeTimers();
    const refreshing = deferred<TasksPageResponse>();
    const loadingMore = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()], { nextCursor: 'cursor', hasMore: true }))
      .mockReturnValueOnce(refreshing.promise)
      .mockReturnValueOnce(loadingMore.promise);
    mount();
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await act(async () => {});
    expect(state().refreshing).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(2);

    await act(async () => { refreshing.resolve(page([task()])); });
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    await act(async () => {});
    expect(state().loadingMore).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.listTasks).toHaveBeenCalledTimes(3);
    await act(async () => { loadingMore.resolve(page([task({ state: 'succeeded' })])); });
  });

  it('manual refresh aborts load-more and isolates cursor and error slots', async () => {
    const more = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()], { nextCursor: '2026-09-24', hasMore: true }))
      .mockImplementationOnce((_params, signal) => {
        signal?.addEventListener('abort', () => more.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        return more.promise;
      })
      .mockResolvedValueOnce(page([task({ state: 'running' })], { nextCursor: 'older', hasMore: true }));
    mount();
    await waitFor(() => expect(state().nextCursor).toBe('2026-09-24'));
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    await waitFor(() => expect(state().loadingMore).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('running'));
    expect(state().nextCursor).toBe('2026-09-24');
    expect(state().paginationError).toBe('');
    expect(api.listTasks).toHaveBeenNthCalledWith(3, { limitDays: 3 }, expect.any(AbortSignal));
  });

  it('ignores an aborted load-more success when the loader ignores abort', async () => {
    const oldMore = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()], { nextCursor: 'cursor', hasMore: true }))
      .mockReturnValueOnce(oldMore.promise)
      .mockResolvedValueOnce(page([task({ state: 'running' })]));
    mount();
    await waitFor(() => expect(state().nextCursor).toBe('cursor'));
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    await waitFor(() => expect(state().loadingMore).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('running'));

    await act(async () => {
      oldMore.resolve(page([task({ id: 'stale-page-task' })], { nextCursor: 'stale-cursor', hasMore: true }));
    });
    expect(state().tasks.map((entry) => entry.id)).toEqual(['task-1']);
    expect(state().nextCursor).toBe('cursor');
    expect(state().hasMore).toBe(true);
  });

  it('deduplicates the same task id across pagination pages', async () => {
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()], { nextCursor: 'cursor', hasMore: true }))
      .mockResolvedValueOnce(page([task()], { nextCursor: null, hasMore: false }));
    mount();
    await waitFor(() => expect(state().nextCursor).toBe('cursor'));
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    await waitFor(() => expect(state().loadingMore).toBe(false));
    expect(state().tasks).toHaveLength(1);
    expect(state().tasks[0]?.id).toBe('task-1');
  });

  it('keeps pagination failures separate and retries the same cursor', async () => {
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([], { nextCursor: 'cursor', hasMore: true }))
      .mockRejectedValueOnce(new Error('page failed'))
      .mockResolvedValueOnce({ days: [], nextCursor: null, hasMore: false });
    mount();
    await waitFor(() => expect(state().nextCursor).toBe('cursor'));
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    await waitFor(() => expect(state().paginationError).toContain('page failed'));
    expect(state().latestError).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'retry more' }));
    await waitFor(() => expect(state().hasMore).toBe(false));
    expect(api.listTasks).toHaveBeenNthCalledWith(3, { before: 'cursor', limitDays: 3 }, expect.any(AbortSignal));
  });

  it('retains existing data after latest fails and retryLatest clears the error', async () => {
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockRejectedValueOnce(new Error('latest failed'))
      .mockResolvedValueOnce(page([task({ state: 'running' })]));
    mount();
    await waitFor(() => expect(state().tasks[0]?.state).toBe('queued'));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().latestError).toContain('latest failed'));
    expect(state().tasks[0]?.state).toBe('queued');

    fireEvent.click(screen.getByRole('button', { name: 'retry latest' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('running'));
    expect(state().latestError).toBe('');
  });

  it('survives StrictMode setup-cleanup-setup and ignores the old success', async () => {
    const old = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks).mockReturnValueOnce(old.promise).mockResolvedValueOnce(page([task({ id: 'fresh' })]));
    mount(true);
    await waitFor(() => expect(state().tasks[0]?.id).toBe('fresh'));
    await act(async () => { old.resolve(page([task({ id: 'stale' })])); });
    expect(state().tasks[0]?.id).toBe('fresh');
    expect(api.listTasks).toHaveBeenCalledTimes(2);
  });

  it('aborts StrictMode and unmount requests and clears polling timers', async () => {
    vi.useFakeTimers();
    const first = deferred<TasksPageResponse>();
    const refresh = deferred<TasksPageResponse>();
    const signals: AbortSignal[] = [];
    vi.mocked(api.listTasks)
      .mockImplementationOnce((_params, signal) => {
        signals.push(signal as AbortSignal);
        return first.promise;
      })
      .mockImplementationOnce((_params, signal) => {
        signals.push(signal as AbortSignal);
        return Promise.resolve(page([task()]));
      })
      .mockImplementationOnce((_params, signal) => {
        signals.push(signal as AbortSignal);
        return refresh.promise;
      });
    const view = mount(true);
    await act(async () => {});
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await act(async () => {});
    expect(signals).toHaveLength(3);
    expect(signals[2]?.aborted).toBe(false);
    view.unmount();
    expect(signals[2]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => { refresh.resolve(page([task({ state: 'succeeded' })])); });
    await act(async () => { first.resolve(page([task({ id: 'stale' })])); });
  });

  it('ignores a StrictMode-cleaned-up rejection', async () => {
    const old = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks).mockReturnValueOnce(old.promise).mockResolvedValueOnce(page([task({ id: 'fresh' })]));
    mount(true);
    await waitFor(() => expect(state().tasks[0]?.id).toBe('fresh'));
    await act(async () => { old.reject(new Error('stale failure')); });
    expect(state().latestError).toBe('');
  });

  it('invalidates an older manual refresh even when its loader ignores abort', async () => {
    const old = deferred<TasksPageResponse>();
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(page([task({ state: 'running' })]));
    mount();
    await waitFor(() => expect(state().tasks[0]?.state).toBe('queued'));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().refreshing).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().tasks[0]?.state).toBe('running'));
    await act(async () => { old.resolve(page([task()])); });
    expect(state().tasks[0]?.state).toBe('running');
    expect(state().refreshing).toBe(false);
  });

  it('rejects an invalid live snapshot without replacing or emitting', async () => {
    vi.mocked(api.listTasks)
      .mockResolvedValueOnce(page([task()]))
      .mockResolvedValueOnce(page([task({ state: 'running', startedAt: null })]));
    mount();
    await waitFor(() => expect(state().tasks[0]?.state).toBe('queued'));
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    await waitFor(() => expect(state().refreshing).toBe(false));
    expect(state().tasks[0]?.state).toBe('queued');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('unread').textContent).toBe('false');
  });

  it('rejects an invalid item state in the first snapshot without storing or emitting it', async () => {
    const invalid = task({
      state: 'running',
      items: [{
        virtualPath: 'one.png', algorithm: 'sha256', state: 'bogus', code: null, message: null,
      } as unknown as TaskRecord['items'][number]],
    });
    vi.mocked(api.listTasks).mockResolvedValueOnce(page([invalid]));
    mount();
    await waitFor(() => expect(state().initialLoading).toBe(false));
    expect(state().tasks).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('unread').textContent).toBe('false');
  });
});

describe('mergeTaskSnapshot', () => {
  it('preserves completed successful items when the backend marks the task result unconfirmed', () => {
    const current = { ...real.running, completed: 1, succeeded: 1, items: real.succeeded.items };
    const incoming = { ...real.interrupted, id: current.id };
    expect(mergeTaskSnapshot(current, incoming)).toMatchObject({ accepted: true, task: incoming, transition: { from: 'running', to: 'failed' } });
    expect(mergeTaskSnapshot(incoming, { ...incoming, items: real.failed.items, succeeded: 0, failed: 1 }).accepted).toBe(false);
  });
  it('accepts UTC offset microseconds and equivalent Z identity, preserving submillisecond identity', () => {
    const queued = { ...real.queued, createdAt: '2026-09-24T12:00:00.123456+00:00' };
    expect(mergeTaskSnapshot(undefined, queued).accepted).toBe(true);
    expect(mergeTaskSnapshot(queued, { ...queued, createdAt: '2026-09-24T12:00:00.123456Z' }).accepted).toBe(true);
    expect(mergeTaskSnapshot(queued, { ...queued, createdAt: '2026-09-24T12:00:00.123457Z' }).accepted).toBe(false);
  });

  it.each(['2026-09-24T12:00:00', '2026-09-24T12:00:00+01:00', '2026-02-30T12:00:00Z', '2026-09-24T24:00:00Z', '2026-09-24T12:61:00Z'])('rejects invalid or non-UTC instant %s', (createdAt) => {
    expect(mergeTaskSnapshot(undefined, task({ createdAt })).accepted).toBe(false);
  });
  it('rejects a first snapshot containing an invalid item state', () => {
    const invalid = task({
      state: 'running',
      items: [{
        virtualPath: 'one.png', algorithm: 'sha256', state: 'bogus', code: null, message: null,
      } as unknown as TaskRecord['items'][number]],
    });

    expect(mergeTaskSnapshot(undefined, invalid).accepted).toBe(false);
  });

  it('accepts legal item jump frames but rejects identity, item-key, and terminal changes', () => {
    const queued = task();
    expect(mergeTaskSnapshot(queued, task({ state: 'succeeded' })).accepted).toBe(true);
    expect(mergeTaskSnapshot(queued, { ...task(), id: 'other' }).accepted).toBe(false);
    expect(mergeTaskSnapshot(queued, { ...task(), kind: 'other' } as unknown as TaskRecord).accepted).toBe(false);
    expect(mergeTaskSnapshot(queued, task({ kind: 'fingerprints', createdAt: '2026-09-24T09:00:00.000Z' })).accepted).toBe(false);
    expect(mergeTaskSnapshot(queued, task({ total: 2 })).accepted).toBe(false);
    expect(mergeTaskSnapshot(queued, task({ items: [{ virtualPath: 'other.png', algorithm: 'sha256', state: 'queued', code: null, message: null }] })).accepted).toBe(false);
    expect(mergeTaskSnapshot(task({ state: 'succeeded' }), task({ state: 'failed' })).accepted).toBe(false);
    expect(mergeTaskSnapshot(task({ state: 'failed' }), task({ state: 'succeeded' })).accepted).toBe(false);
  });

  it('rejects equal aggregate counts that hide one item regressing', () => {
    const a = { virtualPath: 'a', algorithm: 'sha256' as const, state: 'succeeded' as const, code: null, message: null };
    const b = { virtualPath: 'b', algorithm: 'sha256' as const, state: 'running' as const, code: null, message: null };
    const current = task({ state: 'running', total: 2, completed: 1, succeeded: 1, items: [a, b] });
    const incoming = task({ state: 'running', total: 2, completed: 1, succeeded: 1, items: [{ ...a, state: 'running' }, { ...b, state: 'succeeded' }] });
    expect(mergeTaskSnapshot(current, incoming).accepted).toBe(false);
  });

  it('rejects malformed and regressing times as a whole snapshot', () => {
    expect(mergeTaskSnapshot(undefined, task({ startedAt: STARTED }))).toMatchObject({ accepted: false });
    expect(mergeTaskSnapshot(undefined, task({ state: 'running', startedAt: null }))).toMatchObject({ accepted: false });
    expect(mergeTaskSnapshot(undefined, task({ state: 'succeeded', startedAt: FINISHED, finishedAt: STARTED }))).toMatchObject({ accepted: false });
    const current = task({ state: 'running' });
    expect(mergeTaskSnapshot(current, task({ state: 'running', startedAt: CREATED }))).toMatchObject({ accepted: false });
    const terminal = task({ state: 'succeeded', finishedAt: '2026-09-24T10:00:03.000Z' });
    expect(mergeTaskSnapshot(terminal, task({ state: 'succeeded' }))).toMatchObject({ accepted: false, task: terminal });
  });

  it('rejects invalid counts without partially replacing the current task', () => {
    const current = task();
    const result = mergeTaskSnapshot(current, task({ completed: 1, succeeded: 0, failed: 0 }));
    expect(result).toEqual({ accepted: false, task: current });
  });
});
