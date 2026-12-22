// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api/client';
import type { WorkspaceStatus } from './api/types';
import App from './App';
import { LanguageProvider } from './i18n';

vi.mock('./flights/FlightsPage', () => ({ FlightsPage: () => <div>Flights Page</div> }));
vi.mock('./reference/ReferenceLibraryPage', () => ({ ReferenceLibraryPage: () => <div>Reference Page</div> }));
vi.mock('./resources/ResourceMappingsPage', () => ({ ResourceMappingsPage: () => <div>Resources Page</div> }));
vi.mock('./tasks/FeedbackDrawer', () => ({ FeedbackDrawer: () => null }));

const healthyStatus: WorkspaceStatus = {
  persistence: { mode: 'local', schemaVersion: 1, writable: true, loaded: true, persistenceError: null },
  counts: { flights: 0, airlines: 0, airports: 0, aircraftTypes: 0 },
};

function renderApp(status: WorkspaceStatus | Error) {
  vi.spyOn(api, 'status').mockImplementation(async () => {
    if (status instanceof Error) throw status;
    return { status };
  });
  vi.spyOn(api, 'getCatalogs').mockResolvedValue({ airlines: [], airports: [], aircraftTypes: [] });
  vi.spyOn(api, 'listTasks').mockResolvedValue({ days: [], nextCursor: null, hasMore: false });
  return render(<LanguageProvider><App /></LanguageProvider>);
}

describe('workspace health in the application shell', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows an accessible warning icon, tooltip, and visible reasons when degraded', async () => {
    renderApp({
      ...healthyStatus,
      persistence: { ...healthyStatus.persistence, loaded: false, writable: false, persistenceError: 'disk full' },
    });

    const connection = await screen.findByRole('button', { name: /Connection Status: Degraded/i });
    expect(connection.querySelector('[data-testid="WarningAmberOutlinedIcon"]')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('Workspace Degraded');
    expect(screen.getByRole('alert').textContent).toContain('Workspace data is not loaded');
    expect(screen.getByRole('alert').textContent).toContain('Workspace is read-only');
    expect(screen.getByRole('alert').textContent).toContain('Persistence error: disk full');

    fireEvent.mouseOver(connection);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Connection Status: Degraded');
  });

  it('does not show a degraded warning while healthy or offline', async () => {
    const healthy = renderApp(healthyStatus);
    await screen.findByRole('button', { name: /Connection Status: Online/i });
    expect(screen.queryByText('Workspace Degraded')).toBeNull();
    healthy.unmount();
    vi.restoreAllMocks();

    renderApp(new Error('offline'));
    await screen.findByRole('button', { name: /Connection Status: Offline/i });
    expect(screen.queryByText('Workspace Degraded')).toBeNull();
  });
});
