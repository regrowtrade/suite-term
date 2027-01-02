// components/CreateAccountModal.tsx
'use client';

import { useState } from 'react';
import { useAccount } from '@/app/context/AccountContext';
import { X, Loader2, AlertCircle } from 'lucide-react';

interface CreateAccountModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function CreateAccountModal({ isOpen, onClose }: CreateAccountModalProps) {
  const { createNewAccount } = useAccount();
  const [name, setName] = useState('');
  const [balance, setBalance] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError('');

    const success = await createNewAccount(name, balance);
    setLoading(false);

    if (success) {
      setName('');
      setBalance('');
      setError('');
      onClose();
    } else {
      setError('No se pudo crear la cuenta. Intenta de nuevo.');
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
            <h2 className="text-base font-medium text-ink">Nueva cuenta de trading</h2>
            <p className="text-xs text-muted mt-0.5">Separa operativas y balances contables</p>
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
          {error && (
            <div className="flex items-center gap-2 rounded-pill border border-bad bg-bad-soft p-3 text-bad">
              <AlertCircle size={15} className="shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label htmlFor="acc-name" className="font-medium text-ink-2 mb-1.5 block">
              Nombre de la cuenta
            </label>
            <input
              id="acc-name"
              required
              placeholder="Binance Futures, FTMO 50k"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="console-input w-full px-3 py-2"
            />
          </div>

          <div>
            <label htmlFor="acc-balance" className="font-medium text-ink-2 mb-1.5 block">
              Capital inicial (USD)
            </label>
            <input
              id="acc-balance"
              required
              type="number"
              step="0.01"
              max="999999999999.99"
              min="0"
              placeholder="10000.00"
              value={balance}
              onChange={(e) => setBalance(e.target.value)}
              className="console-input measured w-full px-3 py-2"
            />
          </div>

          <div className="pt-2 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="btn-quiet">
              Cancelar
            </button>
            <button type="submit" disabled={loading} className="btn-primary">
              {loading ? <Loader2 className="animate-spin" size={15} aria-hidden="true" /> : 'Crear cuenta'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
