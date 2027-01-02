// components/OnboardingModal.tsx
'use client';

import { useState } from 'react';
import { useAccount } from '@/app/context/AccountContext';
import { Loader2, AlertCircle } from 'lucide-react';
import { Logo } from './Logo';

export function OnboardingModal() {
  const { accounts, isLoading, createNewAccount } = useAccount();
  const [name, setName] = useState('');
  const [balance, setBalance] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  if (isLoading || accounts.length > 0) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    const success = await createNewAccount(name, balance);
    if (!success) {
      setError('No se pudo crear la cuenta inicial. Inténtalo de nuevo.');
    }
    setSubmitting(false);
  }

  return (
    <div className="fixed inset-0 z-[450] flex items-center justify-center bg-paper p-4">
      <div className="w-full max-w-md space-y-6">
        <div className="space-y-3">
          <Logo size="md" />
          <div className="space-y-1">
            <h1 className="text-2xl font-medium text-ink">Crea tu primera cuenta</h1>
            <p className="text-xs text-muted">
              Define un nombre y el capital inicial para iniciar tu bitácora y sincronizar tus operaciones.
            </p>
          </div>
        </div>

        <div className="console-panel p-6">
          {error && (
            <div className="mb-4 flex items-center gap-2 rounded-pill border border-bad bg-bad-soft p-3 text-xs text-bad">
              <AlertCircle size={15} className="shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4 text-xs">
            <div>
              <label htmlFor="onb-name" className="font-medium text-ink-2 mb-1.5 block">
                Nombre de la cuenta
              </label>
              <input
                id="onb-name"
                required
                placeholder="Binance Futures, FTMO 100k"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="console-input w-full px-3 py-2 min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="onb-balance" className="font-medium text-ink-2 mb-1.5 block">
                Capital inicial (USD)
              </label>
              <input
                id="onb-balance"
                required
                type="number"
                step="0.01"
                max="999999999999.99"
                min="0"
                placeholder="10000.00"
                value={balance}
                onChange={(e) => setBalance(e.target.value)}
                className="console-input measured w-full px-3 py-2 min-h-[40px]"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="btn-primary w-full min-h-[42px] text-sm mt-2"
            >
              {submitting ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : 'Crear primera cuenta'}
            </button>
          </form>
        </div>

        <p className="text-xs text-muted">
          Podrás añadir más cuentas en cualquier momento desde el selector lateral.
        </p>
      </div>
    </div>
  );
}
