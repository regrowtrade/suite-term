// components/SettingsModal.tsx
'use client';

import { useState } from 'react';
import { saveCapital } from '@/app/actions';
import { useAccount } from '@/app/context/AccountContext';
import { X, Loader2 } from 'lucide-react';

interface SettingsModalProps {
  version: number;
  target: string | null;
  accountId: number;
  onClose: () => void;
  currentInitialBalance: string;
}

export function SettingsModal({
  target,
  version,
  accountId,
  onClose,
  currentInitialBalance,
}: SettingsModalProps) {
  const [loading, setLoading] = useState(false);
  const { syncCapital, currentBalance, refreshCurrentBalance } = useAccount();
  const [balance, setBalance] = useState(currentInitialBalance);

  const [goal, setGoal] = useState(target ?? '');
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    try {
      const result = await saveCapital(accountId, version, { type: 'settings', initial: balance, target: goal, confirmed });
      if (result.error) setError(result.error);
      else {
        syncCapital(accountId, currentBalance, {
          initialBalance: balance, targetBalance: goal || null, capitalVersion: version + 1,
        });
        onClose();
        await refreshCurrentBalance();
      }
    } catch {
      setError('No se pudo confirmar el cambio. Actualiza la página.');
    } finally {
      setLoading(false);
    }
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
            <h2 className="text-base font-medium text-ink">Capital de la cuenta #{accountId}</h2>
            <p className="text-xs text-muted mt-0.5">Registra depósitos y retiros en Rendimiento.</p>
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
          <label className="block">Capital objetivo (USD, opcional)
            <input className="console-input measured w-full mt-1 px-3 py-2" type="number" min="0.01" step="0.01"
              value={goal} onChange={e => setGoal(e.target.value)} placeholder="Sin objetivo" />
            <span className="text-muted block mt-2">Referencia informativa. Deja el campo vacío para quitarla.</span>
          </label>
          <div>
            <label htmlFor="settings-init-bal" className="font-medium text-ink-2 mb-1.5 block">
              Corregir capital inicial (USD)
            </label>
            <input
              id="settings-init-bal"
              type="number"
              step="0.01"
              min="0"
              required
              value={balance}
              onChange={(e) => { setBalance(e.target.value); setConfirmed(false); }}
              className="console-input measured w-full px-3 py-2 text-lg"
            />
            {balance !== currentInitialBalance && <label className="flex items-start gap-2 text-accent mt-3">
              <input type="checkbox" required checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
              Confirmo que el importe original era incorrecto. Se recalcularán los saldos y las métricas históricas.
            </label>}
          </div>
          {error && <p role="alert" className="text-bad">{error}</p>}

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn-quiet">
              Cancelar
            </button>
            <button type="submit" disabled={loading} className="btn-primary">
              {loading ? <Loader2 className="animate-spin" size={15} aria-hidden="true" /> : 'Guardar cambios'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
