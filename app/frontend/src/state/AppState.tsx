// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

/**
 * Shared application state: status heartbeat, explicitly refreshed catalogs,
 * and the compatibility surface for feedback. The heartbeat observes reachability only; mutation
 * responses are authoritative and their callers refresh relevant data after
 * success. Business data is never periodically synchronized.
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import type { Catalogs, WorkspaceStatus } from '../api/types';
import {
  useWorkspaceHeartbeat,
  type ConnectivityState,
  type WorkspaceDegradedReason,
  type WorkspaceHealth,
} from './useWorkspaceHeartbeat';
import { useFeedback, type FeedbackContext, type NotificationState } from '../feedback/FeedbackCenter';
import { useAsyncResource } from './useAsyncResource';

interface AppStateValue {
  connectivity: ConnectivityState;
  workspaceHealth: WorkspaceHealth;
  workspaceStatus: WorkspaceStatus | null;
  workspaceDegradedReasons: readonly WorkspaceDegradedReason[];
  recheckConnection: () => Promise<void>;
  catalogs: Catalogs | null;
  catalogsLoading: boolean;
  catalogsError: unknown | null;
  refreshCatalogs: () => Promise<Catalogs | undefined>;
  refreshAll: () => Promise<void>;
  notify: (message: string, state?: NotificationState, context?: FeedbackContext) => void;
  showError: (error: unknown, fallback?: string, context?: FeedbackContext) => void;
}

const AppStateContext = createContext<AppStateValue | null>(null);

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { notify, showError } = useFeedback();
  const {
    connectivity,
    health: workspaceHealth,
    status: workspaceStatus,
    degradedReasons: workspaceDegradedReasons,
    recheck: recheckConnection,
  } = useWorkspaceHeartbeat(api.status);
  const loadCatalogs = useCallback((signal: AbortSignal) => api.getCatalogs(signal), []);
  const catalogResource = useAsyncResource(loadCatalogs, { keepDataOnRefresh: true });

  const refreshAll = useCallback(async () => {
    await Promise.all([recheckConnection(), catalogResource.run()]);
  }, [recheckConnection, catalogResource.run]);

  const value = useMemo<AppStateValue>(
    () => ({
      connectivity,
      workspaceHealth,
      workspaceStatus,
      workspaceDegradedReasons,
      recheckConnection,
      catalogs: catalogResource.data,
      catalogsLoading: catalogResource.loading,
      catalogsError: catalogResource.error,
      refreshCatalogs: catalogResource.run,
      refreshAll,
      notify,
      showError,
    }),
    [connectivity, workspaceHealth, workspaceStatus, workspaceDegradedReasons, recheckConnection, catalogResource.data, catalogResource.loading, catalogResource.error, catalogResource.run, refreshAll, notify, showError],
  );

  return (
    <AppStateContext.Provider value={value}>
      {children}
    </AppStateContext.Provider>
  );
}

export function useAppState(): AppStateValue {
  const value = useContext(AppStateContext);
  if (!value) throw new Error('useAppState must be used inside AppStateProvider');
  return value;
}
