// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useDelayedImageLoading } from './useDelayedImageLoading';

function Probe({ src }: { src: string | null }) {
  const { imageRef, showLoading, finishLoading } = useDelayedImageLoading(src);
  return <><img ref={imageRef} alt="probe" src={src ?? undefined} /><button type="button" onClick={finishLoading}>{showLoading ? 'loading' : 'idle'}</button></>;
}

function CompleteProbe() {
  const { imageRef, showLoading } = useDelayedImageLoading('/cached-image');
  useLayoutEffect(() => {
    Object.defineProperty(imageRef.current!, 'complete', { configurable: true, value: true });
  }, [imageRef]);
  return <><img ref={imageRef} alt="cached probe" src="/cached-image" /><span>{showLoading ? 'loading' : 'idle'}</span></>;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useDelayedImageLoading', () => {
  it('waits 150ms before showing and hides immediately when finished', () => {
    vi.useFakeTimers();
    render(<Probe src="/image-a" />);
    expect(screen.getByRole('button').textContent).toBe('idle');
    act(() => vi.advanceTimersByTime(149));
    expect(screen.getByRole('button').textContent).toBe('idle');
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('button').textContent).toBe('loading');
    act(() => screen.getByRole('button').click());
    expect(screen.getByRole('button').textContent).toBe('idle');
  });

  it('does not start a timer when the image completed before the passive effect', () => {
    vi.useFakeTimers();
    render(<CompleteProbe />);
    act(() => vi.advanceTimersByTime(200));
    expect(screen.getByText('idle')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resets when the source changes and clears its timer on unmount', () => {
    vi.useFakeTimers();
    const { rerender, unmount } = render(<Probe src="/image-a" />);
    act(() => vi.advanceTimersByTime(149));
    rerender(<Probe src="/image-b" />);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('button').textContent).toBe('idle');
    unmount();
    act(() => vi.advanceTimersByTime(150));
    expect(vi.getTimerCount()).toBe(0);
  });
});
