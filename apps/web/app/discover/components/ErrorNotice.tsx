'use client';

import { Icon } from '../../../components/Icon';
import styles from '../discover.module.css';

/**
 * A failure the page can explain: what broke, what it means for what is on
 * screen, the raw detail folded away, and a way out - retry or dismiss.
 */
export function ErrorNotice({
  title,
  detail,
  raw,
  className,
  onRetry,
  onDismiss,
}: {
  title: string;
  detail?: string;
  raw?: string;
  className?: string;
  onRetry?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className={`${styles.errorBar}${className ? ` ${className}` : ''}`} role="alert">
      <Icon name="alert" size={15} className={styles.errorIcon} />
      <strong className={styles.errorTitle}>{title}</strong>
      {detail && <span className={styles.errorDetail}>{detail}</span>}
      <span className={styles.errorSpacer} />
      {raw && (
        <details className={styles.errorDetails}>
          <summary>Details</summary>
          <code>{raw}</code>
        </details>
      )}
      <span className={styles.errorActions}>
        {onRetry && (
          <button type="button" className="small" onClick={onRetry}>
            Retry
          </button>
        )}
        <button type="button" className="ghost small" onClick={onDismiss} aria-label="Dismiss">
          <Icon name="x" size={14} />
        </button>
      </span>
    </div>
  );
}
