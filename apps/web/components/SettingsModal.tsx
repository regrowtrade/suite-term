// components/SettingsModal.tsx
'use client';

import { useState } from 'react';
import { updateInitialBalance } from '@/app/actions';
import { X, Loader2 } from 'lucide-react';

interface SettingsModalProps {
  userId: string;
  accountId: number;
  isOpen: boolean;
  onClose: () => void;
  currentInitialBalance: string;
}

export function SettingsModal({
  userId,
  accountId,
  isOpen,
  onClose,
  currentInitialBalance,
}: SettingsModalProps) {
  const [loading, setLoading] = useState(false);
  const [balance, setBalance] = useState(currentInitialBalance);

  if (!isOpen) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    await updateInitialBalance(userId, accountId, balance);
    setLoading(false);
    onClose();
    window.location.reload();
  }

  return (
    <div
      className="fixed inset-0 z-[400] flex items-center justify-center bg-paper-3/85 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm console-panel bg-paper-2 border-rule-2 overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-rule flex justify-between items-center">
          <div>
            <h2 className="text-base font-medium text-ink">Capital inicial</h2>
            <p className="text-xs text-muted mt-0.5">Ajuste de base contable</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar diálogo"
            className="p-1.5 text-muted hover:text-ink rounded-pill hover:bg-paper transition-colors cursor-pointer"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          <div>
            <label htmlFor="settings-init-bal" className="font-medium text-ink-2 mb-1.5 block">
              Capital inicial (USD)
            </label>
            <input
              id="settings-init-bal"
              type="number"
              step="any"
              required
              value={balance}
              onChange={(e) => setBalance(e.target.value)}
              className="console-input measured w-full px-3 py-2 text-lg"
            />
            <p className="text-xs text-muted mt-2 leading-relaxed">
              Al guardar se recalcularán la curva de crecimiento y el retorno neto de esta cuenta.
            </p>
          </div>

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn-quiet">
              Cancelar
            </button>
            <button type="submit" disabled={loading} className="btn-primary">
              {loading ? <Loader2 className="animate-spin" size={15} aria-hidden="true" /> : 'Guardar balance'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
