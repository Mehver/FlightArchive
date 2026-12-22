// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

/**
 * Black-box characterization of ResourceImage's routing contract: raster
 * resources are served from the cached thumbnail route first, SVG paths go
 * straight to the original route (the thumbnail pipeline does not support
 * SVG), and a failed raster render shows the broken-image placeholder
 * instead of falling back to a potentially huge original. Assertions only
 * touch the rendered DOM (img presence and src), never component internals.
 */

// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ResourceImage } from './ResourceImage';
import { LanguageProvider } from '../i18n';

// Vitest runs without globals, so testing-library's automatic cleanup is
// not registered; unmount every render explicitly between tests.
afterEach(cleanup);
afterEach(() => vi.useRealTimers());

function renderResource(ui: React.ReactElement) {
  return render(<LanguageProvider>{ui}</LanguageProvider>);
}

function renderedImg(container: HTMLElement): HTMLImageElement | null {
  return container.querySelector('img');
}

describe('ResourceImage', () => {
  it('serves raster resources from the thumbnail route first', () => {
    renderResource(<ResourceImage resourcePath="inbox/ticket.png" alt="ticket" />);
    const img = screen.getByAltText('ticket');
    expect(img.getAttribute('src')).toBe('/images/inbox/ticket.png');
  });

  it('encodes virtual path segments in the thumbnail URL', () => {
    renderResource(<ResourceImage resourcePath="inbox/my ticket #1.png" alt="ticket" />);
    expect(screen.getByAltText('ticket').getAttribute('src')).toBe('/images/inbox/my%20ticket%20%231.png');
  });

  it('serves SVG resources from the original route directly', () => {
    renderResource(<ResourceImage resourcePath="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg" alt="pass" />);
    expect(screen.getByAltText('pass').getAttribute('src')).toBe(
      '/res/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.svg',
    );
  });

  it('treats the SVG extension case-insensitively', () => {
    renderResource(<ResourceImage resourcePath="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.SVG" alt="logo" />);
    expect(screen.getByAltText('logo').getAttribute('src')).toBe('/res/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.SVG');
  });

  it('shows the broken-image placeholder on raster failure instead of falling back to the original', () => {
    const { container } = renderResource(<ResourceImage resourcePath="inbox/huge.tiff" alt="scan" />);
    const img = screen.getByAltText('scan');
    expect(img.getAttribute('src')).toBe('/images/inbox/huge.tiff');
    fireEvent.error(img);
    // No <img> remains, but the placeholder retains the image's accessible name.
    expect(screen.getByRole('img', { name: 'scan' })).toBeTruthy();
    expect(renderedImg(container)).toBeNull();
    expect(container.firstChild).not.toBeNull();
  });

  it('shows the broken-image placeholder when even an SVG original fails', () => {
    const { container } = renderResource(<ResourceImage resourcePath="inbox/icon.svg" alt="icon" />);
    fireEvent.error(screen.getByAltText('icon'));
    expect(screen.getByRole('img', { name: 'icon' })).toBeTruthy();
    expect(renderedImg(container)).toBeNull();
    expect(container.firstChild).not.toBeNull();
  });

  it('re-evaluates the route when the resource path changes', () => {
    const { rerender } = renderResource(<ResourceImage resourcePath="inbox/ticket.png" alt="resource" />);
    expect(screen.getByAltText('resource').getAttribute('src')).toBe('/images/inbox/ticket.png');
    rerender(<LanguageProvider><ResourceImage resourcePath="inbox/vector.svg" alt="resource" /></LanguageProvider>);
    expect(screen.getByAltText('resource').getAttribute('src')).toBe('/res/inbox/vector.svg');
    rerender(<LanguageProvider><ResourceImage resourcePath="cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg" alt="resource" /></LanguageProvider>);
    expect(screen.getByAltText('resource').getAttribute('src')).toBe('/images/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc.jpg');
  });

  it('recovers from a failed render when a different resource path arrives', () => {
    const { container, rerender } = renderResource(<ResourceImage resourcePath="inbox/broken.png" alt="resource" />);
    fireEvent.error(screen.getByAltText('resource'));
    expect(renderedImg(container)).toBeNull();
    rerender(<LanguageProvider><ResourceImage resourcePath="inbox/working.png" alt="resource" /></LanguageProvider>);
    expect(screen.getByAltText('resource').getAttribute('src')).toBe('/images/inbox/working.png');
  });

  it('only shows a delayed loading indicator and clears it on load or error', () => {
    vi.useFakeTimers();
    const { container } = renderResource(<ResourceImage resourcePath="inbox/slow.png" alt="slow" />);
    expect(screen.queryByLabelText(/loading/i)).toBeNull();
    act(() => vi.advanceTimersByTime(149));
    expect(screen.queryByLabelText(/loading/i)).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByLabelText(/loading/i)).toBeTruthy();
    fireEvent.load(screen.getByAltText('slow'));
    expect(screen.queryByLabelText(/loading/i)).toBeNull();

    fireEvent.error(screen.getByAltText('slow'));
    expect(screen.queryByLabelText(/loading/i)).toBeNull();
    expect(screen.getByRole('img', { name: 'slow' })).toBeTruthy();
    expect(renderedImg(container)).toBeNull();
  });
});
