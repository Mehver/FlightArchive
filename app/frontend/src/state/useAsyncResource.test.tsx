// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { StrictMode, useCallback } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../test/testUtils';
import { useAsyncResource } from './useAsyncResource';

afterEach(cleanup);

describe('useAsyncResource', () => {
  it('loads immediately and supports failure followed by a real retry', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce('ready');
    const { result } = renderHook(() => useAsyncResource(loader));

    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.error).toEqual(new Error('offline')));
    expect(result.current.data).toBeNull();

    await act(async () => { await result.current.retry(); });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ data: 'ready', error: null, loading: false, refreshing: false });
  });

  it('keeps old data while refreshing and after a refresh failure when requested', async () => {
    const refresh = deferred<string>();
    const loader = vi.fn().mockResolvedValueOnce('old').mockImplementationOnce(() => refresh.promise);
    const { result } = renderHook(() => useAsyncResource(loader, { keepDataOnRefresh: true }));
    await waitFor(() => expect(result.current.data).toBe('old'));

    act(() => { void result.current.run(); });
    expect(result.current).toMatchObject({ data: 'old', loading: false, refreshing: true, error: null });
    await act(async () => { refresh.reject(new Error('refresh failed')); await refresh.promise.catch(() => undefined); });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.data).toBe('old');
    expect(result.current.error).toEqual(new Error('refresh failed'));
  });

  it('supports manual first load and clears old data during a non-retaining refresh', async () => {
    const refresh = deferred<string>();
    const loader = vi.fn().mockResolvedValueOnce('old').mockImplementationOnce(() => refresh.promise);
    const { result } = renderHook(() => useAsyncResource(loader, { immediate: false }));
    expect(result.current).toMatchObject({ data: null, loading: false, refreshing: false });
    expect(loader).not.toHaveBeenCalled();

    await act(async () => { await result.current.run(); });
    expect(result.current.data).toBe('old');
    act(() => { void result.current.run(); });
    expect(result.current).toMatchObject({ data: null, loading: true, refreshing: false });
    await act(async () => { refresh.resolve('new'); await refresh.promise; });
    expect(result.current.data).toBe('new');
  });

  it('aborts the previous request and ignores old success and old failure even if the loader ignores abort', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const third = deferred<string>();
    const fourth = deferred<string>();
    const signals: AbortSignal[] = [];
    const loader = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return [first.promise, second.promise, third.promise, fourth.promise][signals.length - 1];
    });
    const { result } = renderHook(() => useAsyncResource(loader));
    act(() => { void result.current.run(); });
    expect(signals[0].aborted).toBe(true);
    await act(async () => { second.resolve('current'); await second.promise; });
    await act(async () => { first.resolve('stale'); await first.promise; });
    expect(result.current.data).toBe('current');

    act(() => { void result.current.run(); });
    act(() => { void result.current.run(); });
    await act(async () => { third.reject(new Error('stale error')); await third.promise.catch(() => undefined); });
    expect(result.current.error).toBeNull();
    await act(async () => { fourth.resolve('latest'); await fourth.promise; });
    expect(result.current.data).toBe('latest');
  });

  it('does not expose AbortError and reset invalidates in-flight work', async () => {
    const pending = deferred<string>();
    const loader = vi.fn().mockImplementationOnce(() => Promise.reject(new DOMException('cancelled', 'AbortError'))).mockImplementationOnce(() => pending.promise);
    const { result } = renderHook(() => useAsyncResource(loader));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();

    act(() => { void result.current.run(); result.current.reset(); });
    await act(async () => { pending.resolve('stale'); await pending.promise; });
    expect(result.current).toMatchObject({ data: null, error: null, loading: false, refreshing: false });
  });

  it('cancels in-flight work without clearing retained data or error and leaves no loading state', async () => {
    const pendingSuccess = deferred<string>();
    const pendingFailure = deferred<string>();
    const signals: AbortSignal[] = [];
    const loader = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return signals.length === 1 ? Promise.resolve('retained')
        : signals.length === 2 ? pendingSuccess.promise
          : pendingFailure.promise;
    });
    const { result } = renderHook(() => useAsyncResource(loader, { keepDataOnRefresh: true }));
    await waitFor(() => expect(result.current.data).toBe('retained'));

    act(() => { void result.current.run(); });
    expect(result.current.refreshing).toBe(true);
    act(() => { result.current.cancel(); });
    expect(signals[1].aborted).toBe(true);
    expect(result.current).toMatchObject({ data: 'retained', error: null, loading: false, refreshing: false });
    await act(async () => { pendingSuccess.resolve('stale'); await pendingSuccess.promise; });
    expect(result.current.data).toBe('retained');

    act(() => { void result.current.run(); });
    act(() => { result.current.cancel(); });
    await act(async () => { pendingFailure.reject(new Error('stale failure')); await pendingFailure.promise.catch(() => undefined); });
    expect(result.current).toMatchObject({ data: 'retained', error: null, loading: false, refreshing: false });
  });

  it('runs the second setup in StrictMode after cleanup', async () => {
    const loader = vi.fn().mockResolvedValue('ready');
    const { result } = renderHook(() => useAsyncResource(loader), { wrapper: StrictMode });
    await waitFor(() => expect(result.current.data).toBe('ready'));
    expect(loader).toHaveBeenCalledTimes(2);
    expect((loader.mock.calls[0][0] as AbortSignal).aborted).toBe(true);
  });

  it('uses the latest loader identity when dependencies change', async () => {
    const values = ['one', 'two'];
    const { result, rerender } = renderHook(({ index }) => {
      const loader = useCallback(async () => values[index], [index]);
      return useAsyncResource(loader);
    }, { initialProps: { index: 0 } });
    await waitFor(() => expect(result.current.data).toBe('one'));
    rerender({ index: 1 });
    await waitFor(() => expect(result.current.data).toBe('two'));
  });
});
