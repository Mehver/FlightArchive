// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

import type { ReactNode } from 'react';
import { Box, Paper } from '@mui/material';

interface RecordCardProps {
  borderColor: string;
  icon?: ReactNode;
  chip?: ReactNode;
  title: ReactNode;
  action?: ReactNode;
  metadata?: ReactNode;
  children?: ReactNode;
  testId?: string;
}

/** Shared visual shell for session notifications and task-history records. */
export function RecordCard({
  borderColor,
  icon,
  chip,
  title,
  action,
  metadata,
  children,
  testId,
}: RecordCardProps) {
  return (
    <Paper
      variant="outlined"
      data-testid={testId}
      sx={{ p: { xs: 1.25, sm: 1.5 }, borderLeft: 4, borderLeftColor: borderColor }}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
        {icon ? <Box sx={{ pt: '1px', flexShrink: 0 }}>{icon}</Box> : null}
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            {chip}
            {title}
            {action ? <Box sx={{ flexShrink: 0, ml: 'auto' }}>{action}</Box> : null}
          </Box>
          {metadata ? <Box sx={{ mt: 0.5 }}>{metadata}</Box> : null}
          {children}
        </Box>
      </Box>
    </Paper>
  );
}
