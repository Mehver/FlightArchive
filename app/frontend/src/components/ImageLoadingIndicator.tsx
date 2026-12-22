// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import { Box, CircularProgress } from '@mui/material';
import { useTranslation } from '../i18n';

/** Non-interactive overlay for an image that is taking long enough to load. */
export function ImageLoadingIndicator({ size = 20 }: { size?: number }) {
  const { t } = useTranslation();
  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
      <CircularProgress size={size} aria-label={t('loading')} />
    </Box>
  );
}
