// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import type { FlightRecord } from '../api/types';
import { deferred } from '../test/testUtils';
import { renderWithAppProviders } from '../test/testUtils';
import { FlightsPage } from './FlightsPage';

const flight = (id: string, flightNumber: string): FlightRecord => ({
  id, airlineCode: 'CA', flightNumber, departureDate: '2026-01-01', departureTime: null,
  arrivalTime: null, departureAirport: 'PEK', arrivalAirport: 'SHA', departureTerminal: null,
  arrivalTerminal: null, aircraftTypeIcao: null, registration: null, seat: null, notes: null,
  paperBoardingPassFrontResourcePath: null, paperBoardingPassBackResourcePath: null,
  electronicBoardingPassResourcePath: null, attachmentResourcePaths: [],
} as unknown as FlightRecord);

describe('FlightsPage async search', () => {
  beforeEach(() => {
    vi.spyOn(api, 'status').mockResolvedValue({ status: { persistence: { mode: 'local', schemaVersion: 1, writable: true, loaded: true, persistenceError: null }, counts: { flights: 0, airlines: 0, airports: 0, aircraftTypes: 0 } } });
    vi.spyOn(api, 'getCatalogs').mockResolvedValue({ airlines: [], airports: [], aircraftTypes: [] });
    vi.spyOn(api, 'listTasks').mockResolvedValue({ days: [], nextCursor: null, hasMore: false });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  async function debounce() {
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 275)); });
  }

  it('debounces, passes signals, and ignores slow old success and old failure', async () => {
    const initial = deferred<{ flights: FlightRecord[] }>();
    const oldQuery = deferred<{ flights: FlightRecord[] }>();
    const current = deferred<{ flights: FlightRecord[] }>();
    const calls: Array<{ params: Record<string, string>; signal?: AbortSignal }> = [];
    vi.spyOn(api, 'listFlights').mockImplementation((params, signal) => {
      calls.push({ params: params ?? {}, signal });
      return [initial.promise, oldQuery.promise, current.promise][calls.length - 1];
    });
    renderWithAppProviders(<FlightsPage />);
    await debounce();
    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'old' } });
    await debounce();
    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'new' } });
    await debounce();
    expect(calls).toHaveLength(3);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls[1].signal?.aborted).toBe(true);
    expect(calls[2].params).toEqual({ q: 'new', airline: '' });

    await act(async () => { current.resolve({ flights: [flight('new', '2')] }); await current.promise; });
    expect(await screen.findByText('1 flight(s)')).toBeTruthy();
    await act(async () => { initial.resolve({ flights: [flight('stale-1', '1'), flight('stale-2', '3')] }); await initial.promise; });
    await act(async () => { oldQuery.reject(new Error('old failure')); await oldQuery.promise.catch(() => undefined); });
    expect(screen.getByText('1 flight(s)')).toBeTruthy();
    expect(screen.queryByText('Failed to load flights.')).toBeNull();
  });

  it('shows first-load error and Retry uses the current condition', async () => {
    const listFlights = vi.spyOn(api, 'listFlights')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ flights: [] });
    renderWithAppProviders(<FlightsPage />);
    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'latest' } });
    await debounce();
    expect(await screen.findByText('Failed to load flights.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listFlights).toHaveBeenCalledTimes(2));
    expect(listFlights.mock.calls[1][0]).toEqual({ q: 'latest', airline: '' });
    expect(await screen.findByText('No Flights Yet')).toBeTruthy();
  });

  it('invalidates pending query work immediately and starts the replacement at the 250ms boundary', async () => {
    vi.useFakeTimers();
    const queryA = deferred<{ flights: FlightRecord[] }>();
    const queryB = deferred<{ flights: FlightRecord[] }>();
    const calls: Array<{ params: Record<string, string>; signal?: AbortSignal }> = [];
    vi.spyOn(api, 'listFlights').mockImplementation((params, signal) => {
      calls.push({ params: params ?? {}, signal });
      return calls.length === 1 ? queryA.promise : queryB.promise;
    });
    renderWithAppProviders(<FlightsPage />);

    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'A' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(calls).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls[0].params).toEqual({ q: 'A', airline: '' });

    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'B' } });
    expect(calls[0].signal?.aborted).toBe(true);
    await act(async () => { queryA.resolve({ flights: [flight('a', 'A1')] }); await queryA.promise; });
    expect(screen.getByText('0 flight(s)')).toBeTruthy();
    expect(screen.queryByText('CA A1')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(calls).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls).toHaveLength(2);
    expect(calls[1].params).toEqual({ q: 'B', airline: '' });
    await act(async () => { queryB.resolve({ flights: [flight('b', 'B2')] }); await queryB.promise; });
    expect(screen.getByText('1 flight(s)')).toBeTruthy();
  });

  it('ignores a pending query failure immediately after the condition changes', async () => {
    const queryA = deferred<{ flights: FlightRecord[] }>();
    const queryB = deferred<{ flights: FlightRecord[] }>();
    vi.spyOn(api, 'listFlights')
      .mockImplementationOnce(() => queryA.promise)
      .mockImplementationOnce(() => queryB.promise);
    renderWithAppProviders(<FlightsPage />);
    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'A' } });
    await debounce();
    fireEvent.change(screen.getByLabelText('Search Flights'), { target: { value: 'B' } });
    await act(async () => { queryA.reject(new Error('A failed')); await queryA.promise.catch(() => undefined); });
    expect(screen.queryByText('Failed to load flights.')).toBeNull();
    await debounce();
    await act(async () => { queryB.resolve({ flights: [flight('b', 'B2')] }); await queryB.promise; });
    expect(screen.getByText('1 flight(s)')).toBeTruthy();
  });

  it('keeps existing results with a local retryable error and retries the current airline without a Snackbar', async () => {
    const listFlights = vi.spyOn(api, 'listFlights')
      .mockResolvedValueOnce({ flights: [flight('old', 'OLD1')] })
      .mockRejectedValueOnce(new Error('search failed'))
      .mockResolvedValueOnce({ flights: [flight('retry', 'NEW2')] });
    vi.spyOn(api, 'getCatalogs').mockResolvedValue({
      airlines: [{
        code: 'CA', icao: 'CCA', nameZh: '中国国际航空', nameEn: 'Air China', alliance: null,
        horizontalLogoResourcePath: null, horizontalDarkLogoResourcePath: null,
        symbolLogoResourcePath: null, brandColors: { primary: null, contrast: null },
      }],
      airports: [],
      aircraftTypes: [],
    });
    renderWithAppProviders(<FlightsPage />);
    await debounce();
    expect(await screen.findByText('1 flight(s)')).toBeTruthy();

    fireEvent.mouseDown(screen.getByLabelText('Airline'));
    fireEvent.click(await screen.findByRole('option', { name: /CA/ }));
    await debounce();
    expect(await screen.findByText('Failed to load flights.')).toBeTruthy();
    expect(screen.getByText('1 flight(s)')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getAllByRole('alert')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(listFlights).toHaveBeenCalledTimes(3));
    expect(listFlights.mock.calls[2][0]).toEqual({ q: '', airline: 'CA' });
    expect(await screen.findByText('1 flight(s)')).toBeTruthy();
    expect(screen.queryByText('Failed to load flights.')).toBeNull();
  });
});
