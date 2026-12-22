// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from '../api/types';
import { ApiError } from '../api/client';
import { FeedbackCenterButton } from '../App';
import { FeedbackDrawer } from '../tasks/FeedbackDrawer';
import {
  notificationSeverity,
  useFeedback,
  type NotificationState,
} from './FeedbackCenter';
import { cleanupTestEnvironment, renderWithFeedbackProviders, renderWithTaskStoreProviders } from '../test/testUtils';

const queuedTask: TaskRecord = {
  id: 'task-queued',
  kind: 'fingerprints',
  state: 'queued',
  createdAt: '2026-09-24T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  total: 1,
  completed: 0,
  succeeded: 0,
  failed: 0,
  items: [{ virtualPath: 'pass.png', algorithm: 'sha256', state: 'queued', code: null, message: null }],
};

function Inspector() {
  const { records, unread, showError } = useFeedback();
  return (
    <>
      <button onClick={() => showError(new ApiError(503, 'resource-committed-refresh-failed', 'refresh failed'))}>B4</button>
      <output data-testid="records">{JSON.stringify(records)}</output>
      <output data-testid="unread">{String(unread)}</output>
    </>
  );
}

function NotifyButton({ state = 'succeeded', message = 'Saved.' }: { state?: NotificationState; message?: string }) {
  const { notify } = useFeedback();
  return <button onClick={() => notify(message, state, { form: 'flight-form' })}>{message}</button>;
}

function BulkFeedback() {
  const { notify } = useFeedback();
  return <button onClick={() => { for (let index = 0; index < 205; index += 1) notify(`Saved ${index}.`); }}>bulk</button>;
}

function SameTickFeedback() {
  const { notify } = useFeedback();
  return <button onClick={() => { notify('First toast.'); notify('Second toast.', 'warning'); notify('Third toast.', 'info'); }}>same tick</button>;
}

function TransitionButton() {
  const { emit } = useFeedback();
  return <button onClick={() => emit({ kind: 'task-transition', task: queuedTask, from: null, to: 'queued', message: 'Task queued.' })}>transition</button>;
}

function SameTickMixedFeedback() {
  const { emit } = useFeedback();
  return <button onClick={() => {
    emit({ kind: 'task-transition', task: queuedTask, from: null, to: 'queued', message: 'First task queued.' });
    emit({ kind: 'notification', state: 'warning', message: 'Second notification.' });
    emit({
      kind: 'task-transition',
      task: { ...queuedTask, id: 'task-failed', state: 'failed', finishedAt: '2026-09-24T10:00:01.000Z', failed: 1 },
      from: 'queued',
      to: 'failed',
      message: 'Third task failed.',
    });
  }}>mixed same tick</button>;
}

function ReadHarness() {
  const { notify, unread, markRead } = useFeedback();
  return (
    <>
      <button onClick={() => notify('Unread event.')}>notify</button>
      <button onClick={markRead}>mark read</button>
      <output data-testid="unread">{String(unread)}</output>
    </>
  );
}

function DrawerHarness() {
  const { notify, unread } = useFeedback();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => notify('Drawer event.')}>drawer notify</button>
      <button onClick={() => notify('Open drawer event.')}>notify while open</button>
      <button onClick={() => setOpen(true)}>open drawer</button>
      <button onClick={() => setOpen(false)}>close drawer</button>
      <FeedbackCenterButton open={open} onOpen={() => setOpen(true)} />
      <output data-testid="unread">{String(unread)}</output>
      <FeedbackDrawer open={open} onClose={() => setOpen(false)} />
    </>
  );
}

beforeEach(() => {
  localStorage.setItem('flightarchive.ui.language', 'en');
});
afterEach(() => {
  cleanupTestEnvironment();
});

describe('FeedbackProvider', () => {
  it('derives the only Snackbar severity from each of the four notification states', () => {
    expect(notificationSeverity('succeeded')).toBe('success');
    expect(notificationSeverity('failed')).toBe('error');
    expect(notificationSeverity('warning')).toBe('warning');
    expect(notificationSeverity('info')).toBe('info');
  });

  it('creates exactly one record, one Snackbar, and unread state for one notification', () => {
    renderFeedback(<><NotifyButton /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Saved.' }));

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('Saved.');
    const records = JSON.parse(screen.getByTestId('records').textContent ?? '[]');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ state: 'succeeded', source: 'session', context: { form: 'flight-form' } });
    expect(records[0]).not.toHaveProperty('severity');
    expect(records[0]).not.toHaveProperty('finalState');
    expect(screen.getByTestId('unread').textContent).toBe('true');
  });

  it('shows same-tick notifications completely in FIFO order when closed', () => {
    renderFeedback(<><SameTickFeedback /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'same tick' }));

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('First toast.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain('Second toast.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('alert').textContent).toContain('Third toast.');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();

    const records = JSON.parse(screen.getByTestId('records').textContent ?? '[]');
    expect(records.map((record: { message: string }) => record.message)).toEqual(['Third toast.', 'Second toast.', 'First toast.']);
  });

  it('advances the FIFO after auto-hide', async () => {
    vi.useFakeTimers();
    renderFeedback(<SameTickFeedback />);
    fireEvent.click(screen.getByRole('button', { name: 'same tick' }));
    expect(screen.getByRole('alert').textContent).toContain('First toast.');

    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(screen.getByRole('alert').textContent).toContain('Second toast.');
  });

  it('emits task transitions to Snackbar and unread without a notification record', () => {
    renderFeedback(<><TransitionButton /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'transition' }));

    expect(screen.getByRole('alert').textContent).toContain('Task queued.');
    expect(JSON.parse(screen.getByTestId('records').textContent ?? '[]')).toHaveLength(0);
    expect(screen.getByTestId('unread').textContent).toBe('true');
  });

  it('shows same-tick task transitions and a notification exactly once in emit FIFO order', async () => {
    vi.useFakeTimers();
    renderFeedback(<><SameTickMixedFeedback /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'mixed same tick' }));

    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('First task queued.');
    expect(screen.queryByText('Second notification.')).toBeNull();
    expect(screen.queryByText('Third task failed.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('Second notification.');
    expect(screen.queryByText('First task queued.')).toBeNull();
    expect(screen.queryByText('Third task failed.')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toContain('Third task failed.');
    expect(screen.queryByText('First task queued.')).toBeNull();
    expect(screen.queryByText('Second notification.')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).toBeNull();

    const records = JSON.parse(screen.getByTestId('records').textContent ?? '[]');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ message: 'Second notification.', state: 'warning', source: 'session' });
  });

  it('supports explicitly marking the session stream as read', () => {
    renderFeedback(<ReadHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'notify' }));
    expect(screen.getByTestId('unread').textContent).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'mark read' }));
    expect(screen.getByTestId('unread').textContent).toBe('false');
  });

  it('exposes the top-bar unread dot state through its accessible button name', () => {
    renderFeedback(<><NotifyButton /><FeedbackCenterButton open={false} onOpen={() => {}} /></>);
    expect(screen.getByRole('button', { name: 'Notifications & Tasks: No Unread Activity' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Saved.' }));
    expect(screen.getByRole('button', { name: 'Notifications & Tasks: Unread Activity' })).toBeTruthy();
  });

  it('marks read while open, including new events, without suppressing their Snackbar', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ days: [], nextCursor: null, hasMore: false }) })));
    renderWithTaskStoreProviders(<DrawerHarness />);

    fireEvent.click(screen.getByRole('button', { name: 'drawer notify' }));
    expect(screen.getByTestId('unread').textContent).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'open drawer' }));
    await waitFor(() => expect(screen.getByTestId('unread').textContent).toBe('false'));

    fireEvent.click(screen.getByText('notify while open'));
    fireEvent.click(screen.getByTitle('Close'));
    expect(screen.getAllByText('Open drawer event.').length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByTestId('unread').textContent).toBe('false'));
    fireEvent.click(screen.getByText('close drawer'));
    expect(screen.getByTestId('unread').textContent).toBe('false');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notifications & Tasks: No Unread Activity' })).toBeTruthy());
  });

  it('retains only the most recent 200 session records', () => {
    renderFeedback(<><BulkFeedback /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'bulk' }));
    const records = JSON.parse(screen.getByTestId('records').textContent ?? '[]');
    expect(records).toHaveLength(200);
    expect(records[0].message).toBe('Saved 204.');
    expect(records[199].message).toBe('Saved 5.');
  });

  it('maps showError through the same failed notification path', () => {
    renderFeedback(<Inspector />);
    fireEvent.click(screen.getByRole('button', { name: 'B4' }));
    const records = JSON.parse(screen.getByTestId('records').textContent ?? '[]');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      code: 'resource-committed-refresh-failed',
      state: 'failed',
      message: 'The change was submitted, but its latest status could not be confirmed. Refresh before trying again.',
    });
  });

  it('renders four distinct card labels instead of treating warning and info as completed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ days: [], nextCursor: null, hasMore: false }) })));
    function FourStates() {
      const { notify } = useFeedback();
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={() => {
          notify('Succeeded notice', 'succeeded');
          notify('Failed notice', 'failed');
          notify('Warning notice', 'warning');
          notify('Info notice', 'info');
          setOpen(true);
        }}>four states</button>
        <FeedbackDrawer open={open} onClose={() => setOpen(false)} />
      </>;
    }
    renderWithTaskStoreProviders(<FourStates />);
    fireEvent.click(screen.getByRole('button', { name: 'four states' }));

    expect(await screen.findByText('Succeeded')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Warning')).toBeTruthy();
    expect(screen.getByText('Info')).toBeTruthy();
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('uses one provider stream and one Snackbar host without duplicate records', () => {
    renderFeedback(<><NotifyButton message="Flights saved." /><NotifyButton message="Resources saved." /><Inspector /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Flights saved.' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resources saved.' }));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(JSON.parse(screen.getByTestId('records').textContent ?? '[]')).toHaveLength(2);
  });
});

function renderFeedback(children: React.ReactNode) {
  return renderWithFeedbackProviders(children);
}
