// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Alert, Snackbar } from '@mui/material';
import type { TaskRecord, TaskState } from '../api/types';
import { ApiError } from '../api/client';
import { useTranslation } from '../i18n';

export type NotificationState = 'succeeded' | 'failed' | 'warning' | 'info';
export type SnackbarSeverity = 'success' | 'error' | 'warning' | 'info';

export interface FeedbackContext {
  /** Short user-facing operation, for example “Save flight”. */
  action?: string;
  /** Relevant resource identifier or path. */
  resource?: string;
  /** Form or module where the operation originated. */
  form?: string;
}

export interface NotificationRecord {
  /** Timestamp-prefixed session id, suitable for future log correlation. */
  id: string;
  createdAt: string;
  state: NotificationState;
  message: string;
  context?: FeedbackContext;
  code?: string;
  source: 'session';
}

/** Compatibility name used by the existing timeline while it is migrated. */
export type FeedbackRecord = NotificationRecord;

export type FeedbackEvent =
  | {
      kind: 'notification';
      state: NotificationState;
      message: string;
      context?: FeedbackContext;
      code?: string;
    }
  | {
      kind: 'task-transition';
      task: TaskRecord;
      from: TaskState | null;
      to: TaskState;
      message: string;
    };

export interface FeedbackValue {
  records: readonly NotificationRecord[];
  unread: boolean;
  emit: (event: FeedbackEvent) => void;
  notify: (message: string, state?: NotificationState, context?: FeedbackContext) => void;
  showError: (error: unknown, fallback?: string, context?: FeedbackContext) => void;
  markRead: () => void;
}

interface SnackbarItem {
  id: string;
  message: string;
  severity: SnackbarSeverity;
}

const FeedbackContextValue = createContext<FeedbackValue | null>(null);
const MAX_RECORDS = 200;

export function notificationSeverity(state: NotificationState): SnackbarSeverity {
  switch (state) {
    case 'succeeded': return 'success';
    case 'failed': return 'error';
    case 'warning': return 'warning';
    case 'info': return 'info';
  }
}

function taskTransitionSeverity(state: TaskState): SnackbarSeverity {
  if (state === 'failed') return 'error';
  if (state === 'succeeded') return 'success';
  return 'info';
}

/** Owns the single session activity stream and the single FIFO Snackbar host. */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [records, setRecords] = useState<NotificationRecord[]>([]);
  const [snackbarQueue, setSnackbarQueue] = useState<SnackbarItem[]>([]);
  const [unread, setUnread] = useState(false);
  const sequence = useRef(0);

  const nextIdentity = useCallback(() => {
    const createdAt = new Date().toISOString();
    sequence.current += 1;
    return { createdAt, id: `${createdAt}-${sequence.current.toString().padStart(4, '0')}` };
  }, []);

  const emit = useCallback((event: FeedbackEvent) => {
    const identity = nextIdentity();
    if (event.kind === 'notification') {
      const record: NotificationRecord = {
        ...identity,
        state: event.state,
        message: event.message,
        context: event.context,
        code: event.code,
        source: 'session',
      };
      setRecords((current) => [record, ...current].slice(0, MAX_RECORDS));
      setSnackbarQueue((current) => [...current, {
        id: identity.id,
        message: event.message,
        severity: notificationSeverity(event.state),
      }]);
    } else {
      setSnackbarQueue((current) => [...current, {
        id: identity.id,
        message: event.message,
        severity: taskTransitionSeverity(event.to),
      }]);
    }
    setUnread(true);
  }, [nextIdentity]);

  const notify = useCallback(
    (message: string, state: NotificationState = 'succeeded', context?: FeedbackContext) => {
      emit({ kind: 'notification', message, state, context });
    },
    [emit],
  );

  const showError = useCallback((error: unknown, fallback?: string, context?: FeedbackContext) => {
    const localizedFallback = fallback ?? t('operationFailed');
    if (error instanceof ApiError && error.code === 'resource-committed-refresh-failed') {
      emit({
        kind: 'notification',
        message: t('resourceCommittedRefreshFailed'),
        state: 'failed',
        context,
        code: error.code,
      });
      return;
    }
    if (error instanceof ApiError) {
      const message = error.code === 'network'
        ? t('apiNetworkUnavailable')
        : error.httpStatus > 0
          ? `${localizedFallback} (${t('apiRequestFailed', { status: error.httpStatus })})`
          : localizedFallback;
      const detail = Array.isArray(error.details) ? t('apiDetails', { count: error.details.length }) : '';
      emit({ kind: 'notification', message: `${message}${detail}`, state: 'failed', context, code: error.code });
      return;
    }
    emit({ kind: 'notification', message: localizedFallback, state: 'failed', context });
  }, [emit, t]);

  const markRead = useCallback(() => setUnread(false), []);
  const dismissCurrent = useCallback(() => setSnackbarQueue((current) => current.slice(1)), []);
  const toast = snackbarQueue[0] ?? null;
  const value = useMemo<FeedbackValue>(
    () => ({ records, unread, emit, notify, showError, markRead }),
    [records, unread, emit, notify, showError, markRead],
  );

  return (
    <FeedbackContextValue.Provider value={value}>
      {children}
      <Snackbar
        key={toast?.id ?? 'empty'}
        open={toast !== null}
        autoHideDuration={toast?.severity === 'error' ? 8000 : 4000}
        onClose={(_event, reason) => { if (reason !== 'clickaway') dismissCurrent(); }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        {toast ? (
          <Alert key={toast.id} variant="filled" severity={toast.severity} onClose={dismissCurrent}>
            {toast.message}
          </Alert>
        ) : undefined}
      </Snackbar>
    </FeedbackContextValue.Provider>
  );
}

export function useFeedback(): FeedbackValue {
  const value = useContext(FeedbackContextValue);
  if (!value) throw new Error('useFeedback must be used inside FeedbackProvider');
  return value;
}

/** Optional access for reusable leaf widgets that can also render standalone in tests/previews. */
export function useOptionalFeedback(): FeedbackValue | null {
  return useContext(FeedbackContextValue);
}
