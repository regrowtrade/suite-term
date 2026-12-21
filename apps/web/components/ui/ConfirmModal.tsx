'use client';

import { useEffect, ReactNode } from 'react';
import { X, AlertTriangle, ShieldAlert, Zap, Loader2, CheckCircle2 } from 'lucide-react';

export interface ConfirmDetailRow {
  label: string;
  value: string;
  tone?: 'default' | 'emerald' | 'rose' | 'amber' | 'cyan';
}

export interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  description?: string;
  details?: ConfirmDetailRow[];
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'neutral' | 'warning' | 'danger' | 'live-order';
  loading?: boolean;
  icon?: ReactNode;
}

const VALUE_TONES: Record<NonNullable<ConfirmDetailRow['tone']>, string> = {
  default: 'text-ink',
  emerald: 'text-ok',
  rose: 'text-bad',
  amber: 'text-accent',
  cyan: 'text-cool',
};

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  details,
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  variant = 'neutral',
  loading = false,
  icon,
}: ConfirmModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && !loading) onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, loading, onClose]);

  if (!isOpen) return null;

  const variantMeta = {
    neutral: {
      iconTone: 'text-cool',
      confirmClass: 'btn-primary',
      defaultIcon: <CheckCircle2 size={18} aria-hidden="true" />,
    },
    warning: {
      iconTone: 'text-accent',
      confirmClass: 'btn-primary',
      defaultIcon: <AlertTriangle size={18} aria-hidden="true" />,
    },
    danger: {
      iconTone: 'text-bad',
      confirmClass: 'btn-danger',
      defaultIcon: <ShieldAlert size={18} aria-hidden="true" />,
    },
    'live-order': {
      iconTone: 'text-accent',
      confirmClass: 'btn-primary',
      defaultIcon: <Zap size={18} aria-hidden="true" />,
    },
  }[variant];

  return (
    <div
      className="fixed inset-0 z-[400] flex items-center justify-center bg-paper-3/85 p-4"
      onClick={() => !loading && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md console-panel bg-paper-2 border-rule-2 overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-rule flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <span className={`mt-0.5 shrink-0 ${variantMeta.iconTone}`}>
              {icon ?? variantMeta.defaultIcon}
            </span>
            <div className="min-w-0">
              <h3 className="text-base font-medium text-ink leading-snug">{title}</h3>
              {description && (
                <p className="text-xs text-muted mt-1 leading-relaxed">{description}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            aria-label="Cerrar diálogo"
            className="p-1.5 text-muted hover:text-ink rounded-pill hover:bg-paper transition-colors disabled:opacity-40 cursor-pointer shrink-0"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {details && details.length > 0 && (
          <div className="bg-paper-3 border-b border-rule divide-y divide-rule">
            {details.map((row, idx) => (
              <div
                key={`${row.label}-${idx}`}
                className="px-5 py-2.5 flex items-center justify-between gap-4 text-xs"
              >
                <span className="text-muted">{row.label}</span>
                <span className={`measured text-right ${VALUE_TONES[row.tone ?? 'default']}`}>
                  {row.value}
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="px-5 py-3.5 bg-paper flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="btn-quiet"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={loading}
            className={variantMeta.confirmClass}
          >
            {loading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
