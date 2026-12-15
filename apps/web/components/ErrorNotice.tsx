import { Icon } from './Icon';
import s from './errorNotice.module.css';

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
    <div className={`${s.errorBar}${className ? ` ${className}` : ''}`} role="alert">
      <Icon name="alert" size={15} className={s.errorIcon} />
      <strong className={s.errorTitle}>{title}</strong>
      {detail && <span className={s.errorDetail}>{detail}</span>}
      <span className={s.errorSpacer} />
      {raw && (
        <details className={s.errorDetails}>
          <summary>Details</summary>
          <code>{raw}</code>
        </details>
      )}
      <span className={s.errorActions}>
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
