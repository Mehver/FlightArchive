// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { useCallback, useEffect, useRef, useState } from 'react';

export interface AsyncResourceState<T> {
  data: T | null;
  error: unknown | null;
  loading: boolean;
  refreshing: boolean;
}

export interface AsyncResource<T> extends AsyncResourceState<T> {
  run(): Promise<T | undefined>;
  retry(): Promise<T | undefined>;
  cancel(): void;
  reset(): void;
}

export interface AsyncResourceOptions {
  immediate?: boolean;
  keepDataOnRefresh?: boolean;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
    || (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError');
}

export function useAsyncResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  options: AsyncResourceOptions = {},
): AsyncResource<T> {
  const { immediate = true, keepDataOnRefresh = false } = options;
  const [state, setState] = useState<AsyncResourceState<T>>({
    data: null,
    error: null,
    loading: immediate,
    refreshing: false,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const mountedRef = useRef(false);
  const identityRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  const run = useCallback(async (): Promise<T | undefined> => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const identity = ++identityRef.current;
    const keepData = keepDataOnRefresh && stateRef.current.data !== null;
    setState((current) => ({
      data: keepData ? current.data : null,
      error: null,
      loading: !keepData,
      refreshing: keepData,
    }));

    try {
      const data = await loader(controller.signal);
      if (mountedRef.current && identityRef.current === identity) {
        setState({ data, error: null, loading: false, refreshing: false });
      }
      return data;
    } catch (error) {
      if (mountedRef.current && identityRef.current === identity) {
        setState((current) => ({
          data: keepData ? current.data : null,
          error: isAbortError(error) || controller.signal.aborted ? null : error,
          loading: false,
          refreshing: false,
        }));
      }
      return undefined;
    } finally {
      if (identityRef.current === identity) controllerRef.current = null;
    }
  }, [keepDataOnRefresh, loader]);

  const reset = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    identityRef.current++;
    setState({ data: null, error: null, loading: false, refreshing: false });
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    identityRef.current++;
    setState((current) => ({ ...current, loading: false, refreshing: false }));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (immediate) void run();
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
      identityRef.current++;
    };
  }, [immediate, run]);

  return { ...state, run, retry: run, cancel, reset };
}
