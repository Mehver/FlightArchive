// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { StrictMode, type ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { vi } from 'vitest';
import { FeedbackProvider } from '../feedback/FeedbackCenter';
import { LanguageProvider } from '../i18n';
import { TaskStoreProvider } from '../state/TaskStore';
import { AppStateProvider } from '../state/AppState';

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function StrictModeWrapper({ children }: { children: ReactNode }) {
  return <StrictMode>{children}</StrictMode>;
}

/** Focused-provider prefix in production dependency order. */
export function FeedbackProviderWrapper({ children }: { children: ReactNode }) {
  return <LanguageProvider><FeedbackProvider>{children}</FeedbackProvider></LanguageProvider>;
}

export function renderWithFeedbackProviders(node: ReactNode, options: { strict?: boolean } = {}) {
  // Keep the providers as the rendered root nodes so tests can rerender that
  // same production prefix without accidentally remounting and losing state.
  const tree = <LanguageProvider><FeedbackProvider>{node}</FeedbackProvider></LanguageProvider>;
  return render(options.strict ? <StrictModeWrapper>{tree}</StrictModeWrapper> : tree);
}

/** Task-aware production prefix: Language -> Feedback -> TaskStore. */
export function renderWithTaskStoreProviders(node: ReactNode, options: { strict?: boolean } = {}) {
  const tree = (
    <LanguageProvider>
      <FeedbackProvider>
        <TaskStoreProvider>{node}</TaskStoreProvider>
      </FeedbackProvider>
    </LanguageProvider>
  );
  return render(options.strict ? <StrictModeWrapper>{tree}</StrictModeWrapper> : tree);
}

/** Full production tree below StrictMode: Language -> Feedback -> TaskStore -> AppState. */
export function renderWithAppProviders(node: ReactNode, options: { strict?: boolean } = {}) {
  const tree = (
    <LanguageProvider>
      <FeedbackProvider>
        <TaskStoreProvider>
          <AppStateProvider>{node}</AppStateProvider>
        </TaskStoreProvider>
      </FeedbackProvider>
    </LanguageProvider>
  );
  return render(options.strict ? <StrictModeWrapper>{tree}</StrictModeWrapper> : tree);
}

export function cleanupTestEnvironment() {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}
