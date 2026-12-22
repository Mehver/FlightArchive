// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskDay, TaskRecord, TasksPageResponse } from '../api/types';
import { FeedbackProvider, useFeedback } from '../feedback/FeedbackCenter';
import { LanguageProvider } from '../i18n';
import { TaskStoreProvider } from '../state/TaskStore';
import { FeedbackDrawer } from './FeedbackDrawer';
import { TasksPage } from './TasksPage';
import { cleanupTestEnvironment, renderWithTaskStoreProviders } from '../test/testUtils';

let intersectionCallback: IntersectionObserverCallback | undefined;

class IntersectionObserverStub {
  constructor(callback: IntersectionObserverCallback) { intersectionCallback = callback; }
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
  readonly root = null;
  readonly rootMargin = '0px';
  readonly thresholds = [0];
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-20260924T100000000000Z-a1b2c3d4',
    kind: 'fingerprints',
    state: 'succeeded',
    createdAt: '2026-09-24T10:00:00.000Z',
    startedAt: '2026-09-24T10:00:01.000Z',
    finishedAt: '2026-09-24T10:00:02.000Z',
    total: 1,
    completed: 1,
    succeeded: 1,
    failed: 0,
    items: [{ virtualPath: 'flight/pass.png', algorithm: 'sha256', state: 'succeeded', code: null, message: null }],
    ...overrides,
  };
}

function runningTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return task({
    state: 'running',
    finishedAt: null,
    completed: 0,
    succeeded: 0,
    failed: 0,
    items: [{ virtualPath: 'flight/pass.png', algorithm: 'sha256', state: 'running', code: null, message: null }],
    ...overrides,
  });
}

function page(days: TaskDay[], nextCursor: string | null = null, hasMore = false): TasksPageResponse {
  return { days, nextCursor, hasMore };
}

function response(body: TasksPageResponse) {
  return { ok: true, json: async () => body };
}

function renderWithProviders(node: React.ReactNode) {
  return renderWithTaskStoreProviders(node);
}

function providerTree(node: React.ReactNode) {
  return <LanguageProvider><FeedbackProvider><TaskStoreProvider>{node}</TaskStoreProvider></FeedbackProvider></LanguageProvider>;
}

function AddSessionRecord() {
  const { notify } = useFeedback();
  return <button type="button" onClick={() => notify('Session event', 'info')}>Add Session Event</button>;
}

beforeEach(() => {
  localStorage.setItem('flightarchive.ui.language', 'en');
  intersectionCallback = undefined;
  vi.stubGlobal('IntersectionObserver', IntersectionObserverStub);
});

afterEach(() => {
  cleanupTestEnvironment();
});

describe('FeedbackDrawer task loading', () => {
  it('hydrates while closed and opening the drawer reuses the global task store', async () => {
    const fetchMock = vi.fn(async () => response(page([])));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = renderWithProviders(<FeedbackDrawer open={false} onClose={() => {}} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    rerender(providerTree(<FeedbackDrawer open onClose={() => {}} />));
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/tasks?limitDays=3', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('keeps active-task polling while the drawer is closed and shows the latest data when reopened', async () => {
    vi.useFakeTimers();
    const running = runningTask();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [running] }])))
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [task()] }])));
    vi.stubGlobal('fetch', fetchMock);
    const view = renderWithProviders(<FeedbackDrawer open onClose={() => {}} />);

    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.rerender(providerTree(<FeedbackDrawer open={false} onClose={() => {}} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    view.rerender(providerTree(<FeedbackDrawer open onClose={() => {}} />));
    expect(screen.getByText('Succeeded')).toBeTruthy();
  });
});

describe('TasksPage day pagination', () => {
  it('keeps session records visible while initial GET is pending and after rejection', async () => {
    let reject!: (error: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((_resolve, rej) => { reject = rej; })));
    renderWithProviders(<><AddSessionRecord /><TasksPage /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Add Session Event' }));
    expect(screen.getByTestId('activity-record').textContent).toContain('Session event');
    expect(screen.getByText('Loading task history…')).toBeTruthy();
    await act(async () => { reject(new Error('offline')); });
    expect(screen.getByTestId('activity-record').textContent).toContain('Session event');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getAllByTestId('activity-record')).toHaveLength(1);
  });

  it('shows Result Unconfirmed for failed tasks with zero failed items', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(page([{ date: '2026-09-24', tasks: [task({ state: 'failed' })] }]))));
    renderWithProviders(<TasksPage />);
    expect((await screen.findByTestId('task-record')).textContent).toContain('Result Unconfirmed');
  });
  it('retries an initial failure and hydrates history without a Snackbar', async () => {
    const loaded = task();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [loaded] }])));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);

    expect((await screen.findByTestId('task-record')).textContent).toContain(loaded.id);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('loads older days with the cursor, de-duplicates days/tasks, and stops at hasMore=false', async () => {
    const newest = task();
    const older = task({
      id: 'task-20260922T090000000000Z-b1b2c3d4',
      createdAt: '2026-09-22T09:00:00.000Z',
      startedAt: '2026-09-22T09:00:01.000Z',
      finishedAt: '2026-09-22T09:00:02.000Z',
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [newest] }], '2026-09-24', true)))
      .mockResolvedValueOnce(response(page([
        { date: '2026-09-22', tasks: [older] },
        { date: '2026-09-22', tasks: [older] },
      ])));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    expect(await screen.findByRole('heading', { name: /September 24, 2026/i })).toBeTruthy();
    await waitFor(() => expect(intersectionCallback).toBeTypeOf('function'));
    await act(async () => {
      intersectionCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });

    expect(await screen.findByRole('heading', { name: /September 22, 2026/i })).toBeTruthy();
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/tasks?before=2026-09-24&limitDays=3', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getAllByText(older.id)).toHaveLength(1);
    expect(screen.getByText('No more task history.')).toBeTruthy();

    await act(async () => {
      intersectionCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps loaded timeline records visible and reports a refresh failure', async () => {
    const loaded = task();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [loaded] }])))
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    expect((await screen.findByTestId('task-record')).textContent).toContain(loaded.id);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    expect(await screen.findByText('Failed to load task history.')).toBeTruthy();
    expect(screen.getByTestId('task-record').textContent).toContain(loaded.id);
  });

  it('keeps loaded records on pagination failure and retries the same cursor', async () => {
    const newest = task();
    const older = task({
      id: 'task-20260922T090000000000Z-b1b2c3d4',
      createdAt: '2026-09-22T09:00:00.000Z',
      startedAt: '2026-09-22T09:00:01.000Z',
      finishedAt: '2026-09-22T09:00:02.000Z',
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [newest] }], '2026-09-24', true)))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response(page([{ date: '2026-09-22', tasks: [older] }])));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    await screen.findByTestId('task-record');
    await waitFor(() => expect(intersectionCallback).toBeTypeOf('function'));
    await act(async () => {
      intersectionCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(screen.getByTestId('task-record').textContent).toContain(newest.id);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByText(older.id)).toBeTruthy();
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/tasks?before=2026-09-24&limitDays=3', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('hydrates successfully under StrictMode without replaying historical feedback', async () => {
    const loaded = task();
    const fetchMock = vi.fn(async () => response(page([{ date: '2026-09-24', tasks: [loaded] }])));
    vi.stubGlobal('fetch', fetchMock);
    renderWithTaskStoreProviders(<TasksPage />, { strict: true });

    expect((await screen.findByTestId('task-record')).textContent).toContain(loaded.id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('TasksPage polling and repaired tasks', () => {
  it('polls the latest page while a task is active, replaces its state, then stops', async () => {
    vi.useFakeTimers();
    const running = runningTask();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [running] }])))
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [task()] }])));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('task-record')).toBeTruthy();
    expect(screen.getByText('Task')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Active' })).toBeTruthy();
    expect(screen.getByTestId('task-record').closest('section')?.getAttribute('aria-labelledby')).toBe('record-group-active');
    expect(screen.getByRole('progressbar', { name: 'Running' })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/tasks?limitDays=3', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByText('Succeeded')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows Session sources and formats timeline headings from local dates', async () => {
    const nearLocalMidnight = task({
      createdAt: new Date(2026, 8, 24, 23, 59, 58).toISOString(),
      startedAt: new Date(2026, 8, 24, 23, 59, 59).toISOString(),
      finishedAt: new Date(2026, 8, 25, 0, 0, 0).toISOString(),
    });
    vi.stubGlobal('fetch', vi.fn(async () => response(page([{ date: '2026-09-24', tasks: [nearLocalMidnight] }]))));
    renderWithProviders(<><AddSessionRecord /><TasksPage /></>);

    expect(await screen.findByRole('heading', { name: /September 25, 2026/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add Session Event' }));
    expect(await screen.findByText('Session')).toBeTruthy();
  });

  it('reschedules active polling when pagination is in flight', async () => {
    vi.useFakeTimers();
    const running = runningTask();
    let resolveOlder!: (value: ReturnType<typeof response>) => void;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [running] }], '2026-09-24', true)))
      .mockImplementationOnce(() => new Promise<ReturnType<typeof response>>((resolve) => { resolveOlder = resolve; }))
      .mockResolvedValueOnce(response(page([{ date: '2026-09-24', tasks: [running] }], '2026-09-24', true)));
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<TasksPage />);

    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(intersectionCallback).toBeTypeOf('function');
    await act(async () => {
      intersectionCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveOlder(response(page([])));
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/tasks?limitDays=3', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('renders a backend-repaired interrupted task as failed with a localized reason', async () => {
    const interrupted = task({
      state: 'failed',
      finishedAt: '2026-09-24T10:02:00.000Z',
      succeeded: 0,
      failed: 1,
      items: [{
        virtualPath: 'flight/pass.png', algorithm: 'sha256', state: 'failed',
        code: 'task_interrupted', message: 'Task was interrupted before completion',
      }],
    });
    vi.stubGlobal('fetch', vi.fn(async () => response(page([{ date: '2026-09-24', tasks: [interrupted] }]))));
    renderWithProviders(<TasksPage />);

    expect(await screen.findByText('Failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '1 item(s)' }));
    expect(await screen.findByText(/results for unfinished work cannot be confirmed/)).toBeTruthy();
  });

  it('localizes task-item resource and infrastructure failure codes', async () => {
    const codes = ['rfg-unavailable', 'resource-conflict', 'resource-not-eligible', 'resource-not-found', 'task_error'];
    const failed = task({
      state: 'failed', succeeded: 0, failed: codes.length, total: codes.length, completed: codes.length,
      items: codes.map((code, index) => ({ virtualPath: `flight/pass-${index}.png`, algorithm: 'sha256' as const, state: 'failed' as const, code, message: null })),
    });
    vi.stubGlobal('fetch', vi.fn(async () => response(page([{ date: '2026-09-24', tasks: [failed] }]))));
    renderWithProviders(<TasksPage />);
    fireEvent.click(await screen.findByRole('button', { name: '5 item(s)' }));

    expect(await screen.findByText(/Resource Service Unavailable/)).toBeTruthy();
    expect(screen.getByText(/Resource mapping changed/)).toBeTruthy();
    expect(screen.getByText(/Resource is not eligible for fingerprinting/)).toBeTruthy();
    expect(screen.getByText(/Resource was not found/)).toBeTruthy();
    expect(screen.getByText(/Task failed unexpectedly/)).toBeTruthy();
  });
});
