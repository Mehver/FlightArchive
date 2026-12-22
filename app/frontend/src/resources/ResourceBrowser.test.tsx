// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { ResourceReviewRow } from '../api/types';
import { useFeedback } from '../feedback/FeedbackCenter';
import { FeedbackProviderWrapper, deferred, renderWithFeedbackProviders } from '../test/testUtils';
import { ResourceBrowser } from './ResourceBrowser';
import { useResourceBrowser, type ResourceBrowserFilter, type ResourceBrowserOrder } from './useResourceBrowser';

afterEach(cleanup);
afterEach(() => vi.unstubAllGlobals());

const capabilities = { ignore: false, unignore: false, release: true, fingerprint: false, rematchTarget: false, rematchCandidate: false };
const rows: ResourceReviewRow[] = [
  { virtualPath: 'objects/a.pdf', localPath: '/a.pdf', state: 'mapped', present: true, sizeBytes: null, fingerprints: [], uses: [], capabilities },
  { virtualPath: 'inbox/z.pdf', localPath: '/z.pdf', state: 'pending', present: true, sizeBytes: null, fingerprints: [], uses: [], capabilities: { ...capabilities, ignore: true } },
  { virtualPath: 'objects/image.png', localPath: '/image.png', state: 'mapped', present: true, sizeBytes: null, fingerprints: [], uses: [], capabilities },
];

function mockReview() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ revision: 'v1', rows }) }) as Response));
}

const pdfOnly: ResourceBrowserFilter = ({ entry }) => entry.virtual_path.endsWith('.pdf');
const pathDescending: ResourceBrowserOrder = (left, right) => right.entry.virtual_path.localeCompare(left.entry.virtual_path);

describe('useResourceBrowser', () => {
  it.each([
    { failure: false, reopen: false }, { failure: true, reopen: false },
    { failure: false, reopen: true }, { failure: true, reopen: true },
  ])('reports a submitted ignore after close (failure=$failure, reopen=$reopen) without changing session', async ({ failure, reopen }) => {
    const mutation = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => String(input).includes('/resources/ignore')
      ? mutation.promise
      : Promise.resolve({ ok: true, json: async () => ({ revision: 'v1', rows }) } as Response));
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook(({ active }) => ({ browser: useResourceBrowser({ active }), feedback: useFeedback() }), {
      initialProps: { active: true }, wrapper: FeedbackProviderWrapper,
    });
    await waitFor(() => expect(result.current.browser.loading).toBe(false));
    act(() => result.current.browser.toggle('inbox/z.pdf'));
    let submitted!: Promise<void>;
    act(() => { submitted = result.current.browser.ignore(); });
    rerender({ active: false });
    if (reopen) rerender({ active: true });
    await waitFor(() => expect(result.current.browser.loading).toBe(false));
    act(() => { result.current.browser.toggle('objects/a.pdf'); result.current.browser.setQuery('a.pdf'); });
    await act(async () => {
      if (failure) mutation.reject(new Error('offline'));
      else mutation.resolve({ ok: true, json: async () => ({ count: 1, ignored: ['inbox/z.pdf'], revision: 'v2' }) } as Response);
      await submitted;
    });
    expect(result.current.feedback.records).toHaveLength(1);
    expect(result.current.feedback.records[0]?.state).toBe(failure ? 'failed' : 'succeeded');
    expect(result.current.browser.picked).toEqual(['objects/a.pdf']);
    expect(result.current.browser.query).toBe('a.pdf');
    if (reopen) expect(result.current.browser.ignoring).toBe(false);
    expect(result.current.browser.actionError).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(reopen ? 3 : 2);
  });
  it('applies caller filters and ordering while owning paging and selection', async () => {
    mockReview();
    const { result } = renderHook(() => useResourceBrowser({ active: true, multiple: true, filter: pdfOnly, order: pathDescending }), { wrapper: FeedbackProviderWrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.visible.map((item) => item.entry.virtual_path)).toEqual(['objects/a.pdf', 'inbox/z.pdf']);

    result.current.toggle('objects/a.pdf');
    await waitFor(() => expect(result.current.picked).toEqual(['objects/a.pdf']));
  });
});

function BrowserHarness() {
  const browser = useResourceBrowser({ active: true, filter: pdfOnly });
  return <ResourceBrowser browser={browser} label="Reusable resources" />;
}

function SessionHarness({ active = true }: { active?: boolean }) {
  const browser = useResourceBrowser({ active });
  const { records } = useFeedback();
  return <><output aria-label="Feedback Count">{records.length}</output><button onClick={() => void browser.ignore()} disabled={!browser.canIgnore}>Ignore Resource</button><ResourceBrowser browser={browser} label="Reusable resources" /></>;
}

function DialogLifetimeHarness() {
  const [open, setOpen] = useState(true);
  const { records } = useFeedback();
  return <>
    <output data-testid="retained-feedback">{JSON.stringify(records)}</output>
    <button onClick={() => setOpen(false)}>Unmount Browser</button>
    {open ? <SessionHarness /> : null}
  </>;
}

describe('ResourceBrowser', () => {
  it.each([false, true])('reports the submitted ignore even when the browser unmounts (failure=%s)', async (failure) => {
    const mutation = deferred<Response>();
    const fetchMock = vi.fn((input: RequestInfo | URL) => String(input).includes('/resources/ignore')
      ? mutation.promise
      : Promise.resolve({ ok: true, json: async () => ({ revision: 'v1', rows }) } as Response));
    vi.stubGlobal('fetch', fetchMock);
    renderWithFeedbackProviders(<DialogLifetimeHarness />);
    fireEvent.click(await screen.findByText('inbox/z.pdf'));
    fireEvent.click(screen.getByRole('button', { name: 'Ignore Resource' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unmount Browser' }));
    await act(async () => {
      if (failure) mutation.reject(new Error('offline'));
      else mutation.resolve({ ok: true, json: async () => ({ count: 1, ignored: ['inbox/z.pdf'], revision: 'v2' }) } as Response);
    });
    const records = JSON.parse(screen.getByTestId('retained-feedback').textContent ?? '[]');
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe(failure ? 'failed' : 'succeeded');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('renders toolbar and interchangeable grid/list representations without a dialog shell', async () => {
    mockReview();
    renderWithFeedbackProviders(<BrowserHarness />);

    expect(await screen.findByText('inbox/z.pdf')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('objects/image.png')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /list view/i }));
    expect(screen.getByRole('table', { name: 'Reusable resources' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Search Resources'), { target: { value: 'a.pdf' } });
    expect(screen.getByRole('radio').textContent).toContain('a.pdf');
  });

  it('shows a load error with a retry that performs a real request', async () => {
    let loads = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      loads += 1;
      if (loads === 1) return { ok: false, status: 503, json: async () => ({ error: { code: 'down', message: 'down' } }) } as Response;
      return { ok: true, json: async () => ({ revision: 'v2', rows }) } as Response;
    }));
    renderWithFeedbackProviders(<SessionHarness />);
    const alert = await screen.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: /retry/i }));
    await screen.findByText('inbox/z.pdf');
    expect(loads).toBe(2);
    expect(screen.getByLabelText('Feedback Count').textContent).toBe('0');
  });

  it('keeps ignore failures local without offering the load retry', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('/resources/ignore')
      ? ({ ok: false, status: 409, json: async () => ({ error: { code: 'conflict', message: 'stale' } }) } as Response)
      : ({ ok: true, json: async () => ({ revision: 'v1', rows }) } as Response)));
    renderWithFeedbackProviders(<SessionHarness />);
    fireEvent.click(await screen.findByText('inbox/z.pdf'));
    fireEvent.click(screen.getByRole('button', { name: 'Ignore Resource' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Resources changed');
    expect(within(alert).queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.getByLabelText('Feedback Count').textContent).toBe('0');
  });

  it('notifies ignore success once and exposes a later refresh failure only as a load error', async () => {
    let ignored = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/resources/ignore')) {
        ignored = true;
        return { ok: true, json: async () => ({ count: 1, ignored: ['inbox/z.pdf'], revision: 'v2' }) } as Response;
      }
      if (ignored) return { ok: false, status: 503, json: async () => ({ error: { code: 'down', message: 'down' } }) } as Response;
      return { ok: true, json: async () => ({ revision: 'v1', rows }) } as Response;
    }));
    renderWithFeedbackProviders(<SessionHarness />);
    fireEvent.click(await screen.findByText('inbox/z.pdf'));
    fireEvent.click(screen.getByRole('button', { name: 'Ignore Resource' }));
    await waitFor(() => expect(screen.getByLabelText('Feedback Count').textContent).toBe('1'));
    expect((await screen.findByText('Could not load resources. Try again.')).closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText('Could not ignore resource.')).toBeNull();
  });

  it('does not publish results from a closed or replaced session', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let call = 0;
    let firstSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      if (call === 1) firstSignal = init?.signal ?? undefined;
      return call === 1 ? first.promise : second.promise;
    }));
    const { result, rerender } = renderHook(({ active }) => useResourceBrowser({ active }), {
      initialProps: { active: true },
      wrapper: FeedbackProviderWrapper,
    });
    rerender({ active: false });
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => first.resolve({ ok: true, json: async () => ({ revision: 'old', rows }) } as Response));
    expect(result.current.visible).toEqual([]);
    rerender({ active: true });
    await act(async () => second.resolve({ ok: true, json: async () => ({ revision: 'new', rows: [rows[0]] }) } as Response));
    await waitFor(() => expect(result.current.visible.map((item) => item.entry.virtual_path)).toEqual(['objects/a.pdf']));
  });
});
