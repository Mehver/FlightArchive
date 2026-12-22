// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import type { TaskRecord } from '../api/types';
import { FeedbackProvider, useFeedback } from '../feedback/FeedbackCenter';
import { LanguageProvider } from '../i18n';
import { renderWithAppProviders } from '../test/testUtils';
import { useTaskStore } from './TaskStore';
import { AppStateProvider, useAppState } from './AppState';

const queuedTask: TaskRecord = {
  id: 'task-provider-order',
  kind: 'fingerprints',
  state: 'queued',
  createdAt: '2026-09-24T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  total: 1,
  completed: 0,
  succeeded: 0,
  failed: 0,
  items: [{ virtualPath: 'flight/pass.png', algorithm: 'sha256', state: 'queued', code: null, message: null }],
};

function ProviderProbe() {
  const app = useAppState();
  const store = useTaskStore();
  const feedback = useFeedback();
  return <>
    <button onClick={() => store.upsertCreatedTask(queuedTask)}>queue task</button>
    <output data-testid="provider-state">{JSON.stringify({
      connectivity: app.connectivity,
      tasks: store.tasksById.size,
      unread: feedback.unread,
    })}</output>
  </>;
}

function CatalogProbe() {
  const app = useAppState();
  const feedback = useFeedback();
  return <>
    <output data-testid="catalog-state">{JSON.stringify({
      loading: app.catalogsLoading,
      failed: app.catalogsError !== null,
      hasData: app.catalogs !== null,
      notifications: feedback.records.length,
    })}</output>
    <button onClick={() => void app.refreshCatalogs()}>retry catalogs</button>
  </>;
}

function WorkspaceProbe() {
  const app = useAppState();
  const feedback = useFeedback();
  return <>
    <output data-testid="workspace-state">{JSON.stringify({
      connectivity: app.connectivity,
      health: app.workspaceHealth,
      schemaVersion: app.workspaceStatus?.persistence.schemaVersion ?? null,
      reasons: app.workspaceDegradedReasons,
      notifications: feedback.records.length,
    })}</output>
    <button onClick={() => void app.recheckConnection()}>recheck workspace</button>
  </>;
}

describe('explicit production provider composition', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('shares one Feedback host and one TaskStore poller with AppState', async () => {
    vi.spyOn(api, 'listTasks').mockResolvedValue({ days: [], nextCursor: null, hasMore: false });
    vi.spyOn(api, 'status').mockResolvedValue({
      status: {
        persistence: { mode: 'local', schemaVersion: 1, writable: true, loaded: true, persistenceError: null },
        counts: { flights: 0, airlines: 0, airports: 0, aircraftTypes: 0 },
      },
    });
    vi.spyOn(api, 'getCatalogs').mockResolvedValue({ airlines: [], airports: [], aircraftTypes: [] });

    renderWithAppProviders(<ProviderProbe />, { strict: true });
    await waitFor(() => expect(api.listTasks).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'queue task' }));

    await waitFor(() => expect(screen.getByTestId('provider-state').textContent).toContain('"tasks":1'));
    expect(screen.getByTestId('provider-state').textContent).toContain('"unread":true');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('exposes catalog load failure and retries without writing feedback', async () => {
    vi.spyOn(api, 'listTasks').mockResolvedValue({ days: [], nextCursor: null, hasMore: false });
    vi.spyOn(api, 'status').mockResolvedValue({
      status: { persistence: { mode: 'local', schemaVersion: 1, writable: true, loaded: true, persistenceError: null }, counts: { flights: 0, airlines: 0, airports: 0, aircraftTypes: 0 } },
    });
    const catalogs = vi.spyOn(api, 'getCatalogs')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ airlines: [], airports: [], aircraftTypes: [] });

    renderWithAppProviders(<CatalogProbe />);
    await waitFor(() => expect(screen.getByTestId('catalog-state').textContent).toContain('"failed":true'));
    expect(screen.getByTestId('catalog-state').textContent).toContain('"notifications":0');

    fireEvent.click(screen.getByRole('button', { name: 'retry catalogs' }));
    await waitFor(() => expect(screen.getByTestId('catalog-state').textContent).toContain('"hasData":true'));
    expect(catalogs).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('catalog-state').textContent).toContain('"notifications":0');
  });

  it('exposes degraded and recovered heartbeat state without writing feedback', async () => {
    const healthy = {
      persistence: { mode: 'local' as const, schemaVersion: 3, writable: true, loaded: true, persistenceError: null },
      counts: { flights: 0, airlines: 0, airports: 0, aircraftTypes: 0 },
    };
    const degraded = {
      ...healthy,
      persistence: { ...healthy.persistence, schemaVersion: 1, loaded: false, persistenceError: 'cannot open workspace' },
    };
    const repeatedDegraded = {
      ...degraded,
      persistence: { ...degraded.persistence, schemaVersion: 2 },
    };
    vi.spyOn(api, 'status')
      .mockResolvedValueOnce({ status: degraded })
      .mockResolvedValueOnce({ status: repeatedDegraded })
      .mockResolvedValueOnce({ status: healthy });
    vi.spyOn(api, 'getCatalogs').mockResolvedValue({ airlines: [], airports: [], aircraftTypes: [] });

    render(<LanguageProvider><FeedbackProvider><AppStateProvider><WorkspaceProbe /></AppStateProvider></FeedbackProvider></LanguageProvider>);
    await waitFor(() => expect(screen.getByTestId('workspace-state').textContent).toContain('"health":"degraded"'));
    expect(screen.getByTestId('workspace-state').textContent).toContain('"connectivity":"online"');
    expect(screen.getByTestId('workspace-state').textContent).toContain('"kind":"notLoaded"');
    expect(screen.getByTestId('workspace-state').textContent).toContain('"notifications":0');

    fireEvent.click(screen.getByRole('button', { name: 'recheck workspace' }));
    await waitFor(() => expect(screen.getByTestId('workspace-state').textContent).toContain('"schemaVersion":2'));
    fireEvent.click(screen.getByRole('button', { name: 'recheck workspace' }));
    await waitFor(() => expect(screen.getByTestId('workspace-state').textContent).toContain('"health":"online"'));
    expect(screen.getByTestId('workspace-state').textContent).toContain('"notifications":0');
  });
});
