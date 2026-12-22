// SPDX-FileCopyrightText: 2026 Mehver (https://github.com/Mehver)
// SPDX-License-Identifier: BSD-3-Clause AND LicenseRef-MITNC-1.0

/**
 * Read-only presentation of the globally owned, log-day-paginated task store.
 * The page may unmount with the drawer without affecting hydration or polling.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  IconButton,
  LinearProgress,
  Typography,
} from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import CloseIcon from '@mui/icons-material/Close';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import HighlightOffIcon from '@mui/icons-material/HighlightOff';
import ScheduleIcon from '@mui/icons-material/Schedule';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import type { TaskItemRecord, TaskRecord, TaskState } from '../api/types';
import { PageHeader } from '../components/PageHeader';
import { EmptyState, ErrorState, LoadingState } from '../components/States';
import { useTranslation } from '../i18n';
import { ALGORITHM_LABEL, RESULT_CODE_KEY } from '../resources/FingerprintDialog';
import { notificationSeverity, useFeedback, type FeedbackRecord } from '../feedback/FeedbackCenter';
import {
  countTasksByState,
  isTaskActive,
  sortTasksNewestFirst,
  taskProgress,
  taskStateColor,
  taskStateKey,
  taskResultKey,
  type TaskStateColor,
} from './taskDisplay';
import { RecordCard } from './RecordCard';
import { buildTimeline } from './timeline';
import { useTaskStore } from '../state/TaskStore';

const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' } as const;
const CHIP_COMPACT = { height: 20, fontSize: '0.65rem' } as const;
/** Status-colored card edge, keyed by the same color scale as the chips. */
const STATE_BORDER: Record<TaskStateColor, string> = {
  default: 'divider',
  info: 'info.main',
  success: 'success.main',
  error: 'error.main',
};

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function formatLocalDate(day: string): string {
  const date = new Date(`${day}T12:00:00`);
  return Number.isNaN(date.getTime())
    ? day
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'long' }).format(date);
}

function ItemStateIcon({ state }: { state: TaskState }) {
  switch (state) {
    case 'running':
      return <CircularProgress size={14} aria-hidden />;
    case 'succeeded':
      return <CheckCircleIcon sx={{ fontSize: 16, display: 'block' }} color="success" aria-hidden />;
    case 'failed':
      return <HighlightOffIcon sx={{ fontSize: 16, display: 'block' }} color="error" aria-hidden />;
    default:
      return <ScheduleIcon sx={{ fontSize: 16, display: 'block' }} color="disabled" aria-hidden />;
  }
}

function TaskItemRow({ item }: { item: TaskItemRecord }) {
  const { t } = useTranslation();
  const failed = item.state === 'failed';
  const codeKey = item.code ? RESULT_CODE_KEY[item.code] : undefined;
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, py: 0.5, flexWrap: 'wrap' }}>
      <Box sx={{ pt: '1px', flexShrink: 0 }}>
        <ItemStateIcon state={item.state} />
      </Box>
      <Typography variant="caption" sx={{ ...MONO, wordBreak: 'break-all', flex: '1 1 180px' }}>
        {item.virtualPath}
      </Typography>
      <Chip
        size="small"
        variant="outlined"
        label={ALGORITHM_LABEL[item.algorithm]}
        sx={{ ...CHIP_COMPACT, fontFamily: MONO.fontFamily, flexShrink: 0 }}
      />
      {failed ? (
        <Typography variant="caption" color="error" sx={{ flexBasis: '100%', pl: 3 }}>
          {codeKey ? `${t(codeKey)} (${item.code ?? ''})` : item.code}
          {item.message ? ` — ${item.message}` : ''}
        </Typography>
      ) : null}
    </Box>
  );
}

function TaskCard({ task }: { task: TaskRecord }) {
  const { t } = useTranslation();
  const active = isTaskActive(task);
  const color = taskStateColor(task.state);
  const progress = taskProgress(task);
  // Finished tasks stay inspectable but collapse by default to keep the
  // list compact; active tasks start expanded so live progress is visible.
  const [expanded, setExpanded] = useState(active);
  return (
    <RecordCard
      testId="task-record"
      borderColor={STATE_BORDER[color]}
      icon={<ItemStateIcon state={task.state} />}
      chip={<Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
        <Chip size="small" variant="outlined" label={t('timelineSourceTask')} />
        {active ? <Chip size="small" color="info" label={t('taskActive')} /> : null}
        <Chip size="small" color={color} variant="outlined" label={t(taskResultKey(task))} />
      </Box>}
      title={
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 650 }}>
            {t('taskKindFingerprints')}
          </Typography>
          <Typography variant="caption" color="text.disabled" sx={{ ...MONO, display: 'block', minWidth: 0 }} noWrap title={task.id}>
            {task.id}
          </Typography>
        </Box>
      }
      action={
        <Button
          size="small"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          endIcon={
            <ExpandMoreIcon
              sx={{ transform: expanded ? 'rotate(180deg)' : 'none', transition: 'transform 150ms' }}
            />
          }
          sx={{ flexShrink: 0 }}
        >
          {t('taskItems', { count: task.items.length })}
        </Button>
      }
      metadata={<Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
        <Typography variant="caption" color="text.secondary" component="time" dateTime={task.createdAt}>
          {t('taskCreated', { time: formatTimestamp(task.createdAt) })}
        </Typography>
        {task.startedAt ? (
          <Typography variant="caption" color="text.secondary" component="time" dateTime={task.startedAt}>
            {t('taskStarted', { time: formatTimestamp(task.startedAt) })}
          </Typography>
        ) : null}
        {task.finishedAt ? (
          <Typography variant="caption" color="text.secondary" component="time" dateTime={task.finishedAt}>
            {t('taskFinished', { time: formatTimestamp(task.finishedAt) })}
          </Typography>
        ) : null}
        <Typography variant="caption" color={task.failed > 0 ? 'error' : 'text.secondary'}>
          {t('taskResults', { succeeded: task.succeeded, failed: task.failed })}
        </Typography>
      </Box>}
    >
      {active ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, mt: 1 }}>
          <LinearProgress
            sx={{ flex: 1 }}
            variant={progress === null ? 'indeterminate' : 'determinate'}
            value={progress === null ? undefined : progress * 100}
            color={color === 'default' ? 'primary' : color}
            aria-label={t(taskStateKey(task.state))}
          />
          <Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
            {task.completed}/{task.total}
          </Typography>
        </Box>
      ) : null}
      <Collapse in={expanded} unmountOnExit>
        <Divider sx={{ my: 1 }} />
        <Box>
          {task.items.map((item) => (
            <TaskItemRow key={`${item.virtualPath}${item.algorithm}`} item={item} />
          ))}
        </Box>
      </Collapse>
    </RecordCard>
  );
}

function ActivityCard({ record }: { record: FeedbackRecord }) {
  const { t } = useTranslation();
  const severity = notificationSeverity(record.state);
  const context = [record.context?.action, record.context?.resource, record.context?.form].filter(Boolean);
  return (
    <RecordCard
      testId="activity-record"
      borderColor={`${severity}.main`}
      icon={record.state === 'failed'
          ? <HighlightOffIcon color="error" sx={{ fontSize: 20, mt: '1px' }} aria-hidden />
          : record.state === 'warning' || record.state === 'info'
            ? <InfoOutlinedIcon color={severity} sx={{ fontSize: 20, mt: '1px' }} aria-hidden />
            : <CheckCircleIcon color="success" sx={{ fontSize: 20, mt: '1px' }} aria-hidden />}
      chip={<Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
        <Chip size="small" variant="outlined" label={t('timelineSourceSession')} />
        <Chip
          size="small"
          color={severity}
          variant="outlined"
          label={t(record.state === 'failed'
            ? 'feedbackStateFailed'
            : record.state === 'warning'
              ? 'feedbackStateWarning'
              : record.state === 'info'
                ? 'feedbackStateInfo'
                : 'feedbackStateSucceeded')}
        />
      </Box>}
      title={<Typography variant="body2" sx={{ fontWeight: 650, flex: 1 }}>{record.message}</Typography>}
      metadata={<>
        {context.length ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.5, wordBreak: 'break-word' }}>
              {context.join(' · ')}
            </Typography>
          ) : null}
          <Box sx={{ display: 'flex', gap: 1, mt: 0.5, flexWrap: 'wrap' }}>
            <Typography variant="caption" color="text.disabled" component="time" dateTime={record.createdAt}>
              {formatTimestamp(record.createdAt)}
            </Typography>
          </Box>
      </>}
    />
  );
}

export function TasksPage({ onClose }: { onClose?: () => void }) {
  const { t } = useTranslation();
  const { records } = useFeedback();
  const {
    days,
    tasksById,
    initialLoading,
    latestError,
    paginationError,
    refreshing,
    loadingMore,
    hasMore,
    nextCursor,
    lastUpdatedAt,
    refreshLatest,
    loadMore,
    retryLatest,
    retryLoadMore,
  } = useTaskStore();
  const loadMoreTargetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const target = loadMoreTargetRef.current;
    if (!target || !hasMore || !nextCursor) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: '160px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, loadMore, nextCursor]);

  const ordered = useMemo(() => sortTasksNewestFirst([...tasksById.values()]), [tasksById]);
  const counts = useMemo(() => countTasksByState(ordered), [ordered]);
  const timeline = useMemo(() => buildTimeline(records, days, Date.now()), [records, days]);
  const summaryStates: readonly TaskState[] = ['running', 'queued', 'failed', 'succeeded'];
  const hasTaskData = tasksById.size > 0;

  return (
    <Box>
      <PageHeader
        title={t('feedbackCenter')}
        actions={
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Button
              variant="outlined"
              startIcon={refreshing ? <CircularProgress size={16} aria-hidden /> : <RefreshIcon />}
              onClick={() => void refreshLatest()}
              disabled={refreshing}
            >
              {t('tasksRefresh')}
            </Button>
            {onClose ? (
              <IconButton aria-label={t('close')} onClick={onClose}>
                <CloseIcon />
              </IconButton>
            ) : null}
          </Box>
        }
      />
      {ordered.length > 0 ? (
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 2 }}>
          <Typography variant="body2" color="text.secondary">
            {t('tasksCount', { count: counts.total })}
          </Typography>
          {summaryStates
            .filter((state) => counts[state] > 0)
            .map((state) => (
              <Chip
                key={state}
                size="small"
                variant="outlined"
                color={taskStateColor(state)}
                label={`${t(taskStateKey(state))} ${counts[state]}`}
              />
            ))}
          {lastUpdatedAt ? (
            <Typography variant="caption" color="text.disabled" sx={{ ml: 'auto' }}>
              {t('tasksLastUpdated', { time: formatTimestamp(lastUpdatedAt) })}
            </Typography>
          ) : null}
        </Box>
      ) : null}
      {!hasTaskData && latestError ? (
        <ErrorState message={t('tasksLoadFailed')} onRetry={() => void retryLatest()} />
      ) : !hasTaskData && initialLoading ? (
        <LoadingState label={t('tasksLoading')} />
      ) : null}
      {timeline.length === 0 && !initialLoading && !latestError ? <EmptyState title={t('feedbackTimelineEmpty')} /> : null}
      {timeline.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }} aria-live="polite">
          {timeline.map((group) => (
            <Box
              component="section"
              key={group.active ? 'active' : group.localDateKey}
              aria-labelledby={group.active ? 'record-group-active' : `record-day-${group.localDateKey}`}
            >
              <Typography
                id={group.active ? 'record-group-active' : `record-day-${group.localDateKey}`}
                component="h3"
                variant="subtitle1"
                sx={{ mb: 1, fontWeight: 700 }}
              >
                {group.active ? t('timelineGroupActive') : formatLocalDate(group.localDateKey)}
              </Typography>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                {group.entries.map((entry) => entry.kind === 'task'
                  ? <TaskCard key={`task-${entry.id}`} task={entry.task} />
                  : <ActivityCard key={`notification-${entry.id}`} record={entry.record} />)}
              </Box>
            </Box>
          ))}
        </Box>
      ) : null}
      {hasTaskData && latestError ? (
        <Box role="alert" sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 2 }}>
          <Typography variant="caption" color="error">{t('tasksLoadFailed')}</Typography>
          <Button size="small" onClick={() => void retryLatest()}>{t('retry')}</Button>
        </Box>
      ) : null}
      {paginationError ? (
        <Box role="alert" sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 2 }}>
          <Typography variant="caption" color="error">{t('tasksLoadFailed')}</Typography>
          <Button size="small" onClick={() => void retryLoadMore()}>{t('retry')}</Button>
        </Box>
      ) : null}
      {hasTaskData || hasMore ? (
        <Box ref={loadMoreTargetRef} data-testid="tasks-load-more-sentinel" sx={{ minHeight: 1, pt: 2, textAlign: 'center' }}>
          {loadingMore ? <CircularProgress size={20} aria-label={t('tasksLoadingMore')} /> : null}
          {!hasMore && ordered.length > 0 ? <Typography variant="caption" color="text.disabled">{t('tasksHistoryEnd')}</Typography> : null}
        </Box>
      ) : null}
    </Box>
  );
}
