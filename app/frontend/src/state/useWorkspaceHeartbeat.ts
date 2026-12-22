// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { useCallback, useEffect, useRef, useState } from 'react';
import type { StatusResponse, WorkspaceStatus } from '../api/types';

export type ConnectivityState = 'checking' | 'online' | 'offline';
export type WorkspaceHealth = ConnectivityState | 'degraded';
export type WorkspaceDegradedReason =
  | { kind: 'statusUnavailable' }
  | { kind: 'notLoaded' }
  | { kind: 'notWritable' }
  | { kind: 'persistenceError'; detail: string };

export function deriveWorkspaceDegradedReasons(
  connectivity: ConnectivityState,
  status: WorkspaceStatus | null,
): WorkspaceDegradedReason[] {
  if (connectivity !== 'online') return [];
  if (status === null) return [{ kind: 'statusUnavailable' }];

  const reasons: WorkspaceDegradedReason[] = [];
  if (!status.persistence.loaded) reasons.push({ kind: 'notLoaded' });
  if (!status.persistence.writable) reasons.push({ kind: 'notWritable' });
  if (status.persistence.persistenceError !== null) {
    reasons.push({ kind: 'persistenceError', detail: status.persistence.persistenceError });
  }
  return reasons;
}

export function deriveWorkspaceHealth(
  connectivity: ConnectivityState,
  status: WorkspaceStatus | null,
): WorkspaceHealth {
  if (connectivity !== 'online') return connectivity;
  return deriveWorkspaceDegradedReasons(connectivity, status).length === 0 ? 'online' : 'degraded';
}

export interface WorkspaceHeartbeat {
  connectivity: ConnectivityState;
  health: WorkspaceHealth;
  status: WorkspaceStatus | null;
  degradedReasons: readonly WorkspaceDegradedReason[];
  recheck: () => Promise<void>;
}

/** The cheap status endpoint is the only periodically synchronized API. */
export function useWorkspaceHeartbeat(
  checkStatus: (signal?: AbortSignal) => Promise<StatusResponse>,
  intervalMs = 30_000,
): WorkspaceHeartbeat {
  const [connectivity, setConnectivity] = useState<ConnectivityState>('checking');
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const checkStatusRef = useRef(checkStatus);
  checkStatusRef.current = checkStatus;
  const recheckRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    let mounted = true;
    let sequence = 0;
    let controller: AbortController | null = null;

    const check = async (foreground: boolean) => {
      controller?.abort();
      controller = new AbortController();
      const request = ++sequence;
      // Polling retains its current visible state so a healthy connection does
      // not flicker every 30 seconds; explicit checks communicate activity.
      if (foreground && mounted) setConnectivity('checking');
      try {
        const response = await checkStatusRef.current(controller.signal);
        if (mounted && request === sequence) {
          // Keep rendering safe if an endpoint response omits status. The
          // connection responded, but persistence health cannot be established.
          setStatus(response.status ?? null);
          setConnectivity('online');
        }
      } catch {
        if (mounted && request === sequence) setConnectivity('offline');
      }
    };

    recheckRef.current = () => check(true);
    void check(true);
    const timer = window.setInterval(() => { void check(false); }, intervalMs);
    return () => {
      mounted = false;
      ++sequence;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [intervalMs]);

  const recheck = useCallback(() => recheckRef.current(), []);
  const health = deriveWorkspaceHealth(connectivity, status);
  const degradedReasons = deriveWorkspaceDegradedReasons(connectivity, status);
  return { connectivity, health, status, degradedReasons, recheck };
}
