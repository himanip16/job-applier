'use client';

import { useEffect, useRef } from 'react';

interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  message: string;
  variant?: 'default' | 'danger';
  confirmLabel?: string;
  cancelLabel?: string;
  isSubmitting?: boolean;
  error?: string;
  dismissOnBackdrop?: boolean;
  showInput?: boolean;
  inputLabel?: string;
  inputPlaceholder?: string;
  inputRequired?: boolean;
  inputValue?: string;
  onInputChange?: (value: string) => void;
  onConfirm: (inputValue?: string) => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  isOpen,
  title,
  message,
  variant = 'default',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  isSubmitting = false,
  error,
  dismissOnBackdrop = true,
  showInput = false,
  inputLabel,
  inputPlaceholder = '',
  inputRequired = false,
  inputValue = '',
  onInputChange,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      previousActiveElement.current = document.activeElement as HTMLElement;
      const timer = setTimeout(() => {
        if (showInput) {
          const textarea = dialogRef.current?.querySelector('textarea') as HTMLTextAreaElement | null;
          textarea?.focus();
        } else {
          const confirmButton = dialogRef.current?.querySelector('button.confirm-button') as HTMLButtonElement | null;
          confirmButton?.focus();
        }
      }, 50);

      const handleEscape = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !isSubmitting) {
          onCancel();
        }
      };

      document.addEventListener('keydown', handleEscape);

      return () => {
        clearTimeout(timer);
        document.removeEventListener('keydown', handleEscape);
      };
    } else {
      previousActiveElement.current?.focus();
    }
  }, [isOpen, showInput, isSubmitting, onCancel]);

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (dismissOnBackdrop && !isSubmitting && e.target === e.currentTarget) {
      onCancel();
    }
  };

  const handleConfirm = () => {
    if (inputRequired && showInput && !inputValue.trim()) {
      return;
    }
    onConfirm(inputValue);
  };

  if (!isOpen) return null;

  const isDanger = variant === 'danger';
  const confirmDisabled = isSubmitting || (inputRequired && showInput && !inputValue.trim());

  return (
    <div
      className="modal-backdrop"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-labelledby="dialog-title"
      aria-describedby="dialog-message"
    >
      <div className="modal" ref={dialogRef} onClick={(e) => e.stopPropagation()}>
        <h2 id="dialog-title" style={{ margin: '0 0 0.5rem' }}>{title}</h2>
        <p id="dialog-message" className="sub" style={{ marginBottom: '1rem' }}>{message}</p>

        {error && (
          <p className="error" style={{ marginBottom: '1rem', color: 'var(--warn)' }}>
            {error}
          </p>
        )}

        {showInput && (
          <label className="field" style={{ marginBottom: '1rem' }}>
            <span>
              {inputLabel || inputPlaceholder}
              {inputRequired && ' *'}
            </span>
            <textarea
              value={inputValue}
              onChange={(e) => onInputChange?.(e.target.value)}
              placeholder={inputPlaceholder || '(optional)'}
              style={{ minHeight: '80px' }}
              disabled={isSubmitting}
            />
          </label>
        )}

        <div className="row" style={{ justifyContent: 'flex-end', gap: '0.5rem' }}>
          <button onClick={onCancel} disabled={isSubmitting}>
            {cancelLabel}
          </button>
          <button
            className={isDanger ? 'danger' : 'primary'}
            onClick={handleConfirm}
            disabled={confirmDisabled}
          >
            {isSubmitting ? 'Processing…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}