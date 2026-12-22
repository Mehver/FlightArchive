// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { useCallback, useEffect, useRef, useState } from 'react';

/** Delays image loading affordances so cached images do not flash a spinner. */
export function useDelayedImageLoading(src: string | null | undefined, enabled = true, delayMs = 150) {
  const [showLoading, setShowLoading] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const timerRef = useRef<number | undefined>(undefined);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  const finishLoading = useCallback(() => {
    clearTimer();
    setShowLoading(false);
  }, [clearTimer]);

  useEffect(() => {
    clearTimer();
    setShowLoading(false);
    if (enabled && src && !imageRef.current?.complete) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        setShowLoading(true);
      }, delayMs);
    }
    return clearTimer;
  }, [clearTimer, delayMs, enabled, src]);

  return { imageRef, showLoading, finishLoading };
}
