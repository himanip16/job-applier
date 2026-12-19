'use client';

import { ErrorNotice } from '../../../components/ErrorNotice';
import styles from '../discover.module.css';

/**
 * The page's one message slot. A success or a neutral note is a single line -
 * a long breakdown folds behind "Details" - and a failure is the error bar
 * with its raw detail and a way out. Per-card errors are a separate concern
 * and never come through here.
 */
export type NoticeData =
  | { type: 'good' | 'info'; text: string; details?: string }
  | { type: 'bad'; title?: string; text?: string; raw?: string; onRetry?: () => void; kind?: 'list' };

export function Notice({
  notice,
  className,
  onDismiss,
}: {
  notice: NoticeData;
  className?: string;
  onDismiss: () => void;
}) {
  if (notice.type === 'bad') {
    return (
      <ErrorNotice
        className={className}
        title={notice.title ?? 'Something went wrong'}
        detail={notice.text}
        raw={notice.raw}
        onRetry={notice.onRetry}
        onDismiss={onDismiss}
      />
    );
  }
  return (
    <div className={`notice ${notice.type === 'good' ? 'good' : ''}${className ? ` ${className}` : ''}`} role="status">
      <span>{notice.text}</span>
      {notice.details && (
        <details className={styles.noticeDetails}>
          <summary>Details</summary>
          <span>{notice.details}</span>
        </details>
      )}
    </div>
  );
}
