// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

/**
 * Flight display page: the product's centre. One shared filter/search bar
 * drives the same API results into two user-switchable views
 * (concise list and card grid); every record opens the full
 * flight-detail sheet. Browse-only: no create/edit/delete controls.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  MenuItem,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
} from '@mui/material';
import GridViewOutlinedIcon from '@mui/icons-material/GridViewOutlined';
import ViewListOutlinedIcon from '@mui/icons-material/ViewListOutlined';
import { api } from '../api/client';
import type { FlightRecord } from '../api/types';
import { useAppState } from '../state/AppState';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { displayName } from '../utils/format';
import { FlightDetailDialog } from './FlightDetailDialog';
import { FlightListView } from './FlightListView';
import { FlightGridView } from './FlightGridView';
import { useFlightViewMode, type FlightViewMode } from './flightViewPreference';
import { useTranslation } from '../i18n';
import { useAsyncResource } from '../state/useAsyncResource';

export function FlightsPage() {
  const { t } = useTranslation();
  const { catalogs } = useAppState();
  const [query, setQuery] = useState('');
  const [airline, setAirline] = useState('');
  const [viewMode, setViewMode] = useFlightViewMode();
  const [detail, setDetail] = useState<FlightRecord | null>(null);

  const load = useCallback(
    async (signal: AbortSignal) => (await api.listFlights({ q: query, airline }, signal)).flights,
    [query, airline],
  );
  const flightsResource = useAsyncResource(load, { immediate: false, keepDataOnRefresh: true });
  const flights = flightsResource.data;

  useEffect(() => {
    const handle = window.setTimeout(() => void flightsResource.run(), 250);
    return () => window.clearTimeout(handle);
  }, [flightsResource.run]);

  const airlineNames = useMemo(() => new Map((catalogs?.airlines ?? []).map((item) => [item.code, displayName(item.nameZh, item.nameEn, t('notAvailable'))])), [catalogs, t]);
  const airlines = useMemo(() => new Map((catalogs?.airlines ?? []).map((item) => [item.code, item])), [catalogs]);
  const airports = useMemo(() => new Map((catalogs?.airports ?? []).map((item) => [item.code, item])), [catalogs]);

  const viewProps = {
    flights: flights ?? [],
    airlineNames,
    airlines,
    airports,
    onOpen: setDetail,
  };

  const viewToggle = (
    <ToggleButtonGroup
      size="small"
      exclusive
      value={viewMode}
      onChange={(_event, next: FlightViewMode | null) => {
        if (next) setViewMode(next);
      }}
      aria-label={t('switchDisplayView')}
    >
      <ToggleButton value="list" aria-label={t('viewList')}>
        <Tooltip title={t('viewList')}>
          <ViewListOutlinedIcon fontSize="small" />
        </Tooltip>
      </ToggleButton>
      <ToggleButton value="grid" aria-label={t('viewGrid')}>
        <Tooltip title={t('viewGrid')}>
          <GridViewOutlinedIcon fontSize="small" />
        </Tooltip>
      </ToggleButton>
    </ToggleButtonGroup>
  );

  return (
    <Box>
      <PageHeader
        title={t('flightDisplay')}
        subtitle={t('archiveCount', { count: flights?.length ?? 0 })}
        actions={viewToggle}
      />

      <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', mb: 2 }}>
        <TextField
          size="small"
          label={t('search')}
          value={query}
          onChange={(e) => {
            flightsResource.cancel();
            setQuery(e.target.value);
          }}
          sx={{ minWidth: 220, flex: '1 1 220px' }}
          slotProps={{ htmlInput: { 'aria-label': t('searchFlights') } }}
        />
        <TextField
          size="small"
          select
          label={t('airline')}
          value={airline}
          onChange={(e) => {
            flightsResource.cancel();
            setAirline(e.target.value);
          }}
          sx={{ minWidth: 180 }}
        >
          <MenuItem value="">{t('allAirlines')}</MenuItem>
          {(catalogs?.airlines ?? []).map((a) => (
            <MenuItem key={a.code} value={a.code}>
              {a.code} — {displayName(a.nameZh, a.nameEn, t('notAvailable'))}
            </MenuItem>
          ))}
        </TextField>
      </Box>

      {flightsResource.error && flights !== null ? (
        <Alert
          severity="error"
          sx={{ mb: 2 }}
          action={(
            <Button color="inherit" size="small" onClick={() => void flightsResource.retry()}>
              {t('retry')}
            </Button>
          )}
        >
          {t('failedToLoadFlights')}
        </Alert>
      ) : null}

      {flightsResource.error && flights === null ? (
        <ErrorState message={t('failedToLoadFlights')} onRetry={() => void flightsResource.retry()} />
      ) : flights === null ? (
        <LoadingState label={t('loadingFlights')} />
      ) : flights.length === 0 ? (
        <EmptyState
          title={t('noFlights')}
          hint={t('noFlightsHint')}
        />
      ) : viewMode === 'grid' ? (
        <FlightGridView {...viewProps} />
      ) : (
        <FlightListView {...viewProps} />
      )}

      <FlightDetailDialog
        flight={detail}
        catalogs={catalogs}
        airlineNames={airlineNames}
        open={detail !== null}
        onClose={() => setDetail(null)}
      />
    </Box>
  );
}
