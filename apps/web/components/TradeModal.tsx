// components/TradeModal.tsx
'use client';

import { useState } from 'react';
import { createTrade, updateTrade } from '@/app/actions';
import { useAccount } from '@/app/context/AccountContext';
import { X, Loader2, ShieldCheck, Clock, Layers, Lock, TrendingUp, TrendingDown } from 'lucide-react';

export interface TradeRecord {
  id?: number | string;
  symbol?: string;
  type?: string;
  strategy?: string | null;
  entryPrice?: string | number | null;
  exitPrice?: string | number | null;
  size?: string | number | null;
  stopLoss?: string | number | null;
  takeProfit?: string | number | null;
  isHedge?: boolean | null;
  hedgeTriggered?: boolean | null;
  hedgeStatus?: string | null;
  riskPercentage?: string | number | null;
  riskAmount?: string | number | null;
  frozenLoss?: string | number | null;
  hedgePnl?: string | number | null;
  hedgePnlPercent?: string | number | null;
  [key: string]: unknown;
}

interface TradeModalProps {
  userId: string;
  accountId: number;
  isOpen: boolean;
  onClose: () => void;
  tradeToEdit?: TradeRecord | null; 
}

const STRATEGIES = [
  "Hedge / Cobertura",
  "Price Action",
  "Smart Money / ICT",
  "Breakout",
  "Trend Following",
  "Reversal",
  "Scalping",
  "News / Fundamental",
  "Algorithmic"
];

function TradeModalForm({ 
  userId, 
  accountId, 
  onClose, 
  tradeToEdit 
}: { 
  userId: string; 
  accountId: number; 
  onClose: () => void; 
  tradeToEdit?: TradeRecord | null;
}) {
  const { selectedAccount, refreshCurrentBalance } = useAccount();
  const [loading, setLoading] = useState(false);
  const [type, setType] = useState<string>(tradeToEdit?.type ? String(tradeToEdit.type) : 'LONG');

  const [entryPrice, setEntryPrice] = useState<string>(tradeToEdit?.entryPrice ? String(tradeToEdit.entryPrice) : '');
  const [stopLoss, setStopLoss] = useState<string>(tradeToEdit?.stopLoss ? String(tradeToEdit.stopLoss) : '');
  const [size, setSize] = useState<string>(tradeToEdit?.size ? String(tradeToEdit.size) : '');

  // Hedge Mode state
  const [isHedge, setIsHedge] = useState<boolean>(Boolean(tradeToEdit?.isHedge));
  const [riskPercentage, setRiskPercentage] = useState<string>(tradeToEdit?.riskPercentage ? String(tradeToEdit.riskPercentage) : '');
  
  // Calculate initial risk amount if not set
  const initialCalculatedRisk = (() => {
    if (tradeToEdit?.riskAmount) return String(tradeToEdit.riskAmount);
    if (tradeToEdit?.entryPrice && tradeToEdit?.stopLoss && tradeToEdit?.size) {
      const e = parseFloat(String(tradeToEdit.entryPrice));
      const sl = parseFloat(String(tradeToEdit.stopLoss));
      const sz = parseFloat(String(tradeToEdit.size));
      if (!isNaN(e) && !isNaN(sl) && !isNaN(sz)) {
        const autoRisk = Math.abs(e - sl) * sz;
        if (autoRisk > 0) return autoRisk.toFixed(2);
      }
    }
    return '';
  })();

  const [riskAmount, setRiskAmount] = useState<string>(initialCalculatedRisk);
  const [frozenLoss, setFrozenLoss] = useState<string>(
    tradeToEdit?.frozenLoss ? String(tradeToEdit.frozenLoss) : initialCalculatedRisk
  );

  const [hedgeTriggered, setHedgeTriggered] = useState<boolean>(Boolean(tradeToEdit?.hedgeTriggered));
  const [hedgeStatus, setHedgeStatus] = useState<'WIN' | 'LOSS' | 'BREAKEVEN' | 'MANAGING'>(
    tradeToEdit?.hedgeStatus === 'WIN' ? 'WIN' :
    tradeToEdit?.hedgeStatus === 'LOSS' ? 'LOSS' :
    tradeToEdit?.hedgeStatus === 'BREAKEVEN' ? 'BREAKEVEN' : 'MANAGING'
  );

  const [hedgePnl, setHedgePnl] = useState<string>(tradeToEdit?.hedgePnl ? String(tradeToEdit.hedgePnl) : '');
  const [hedgePnlPercent, setHedgePnlPercent] = useState<string>(tradeToEdit?.hedgePnlPercent ? String(tradeToEdit.hedgePnlPercent) : '');

  const isRiskFixed = Boolean(tradeToEdit && (tradeToEdit.riskPercentage || tradeToEdit.riskAmount));

  const handleAutoCalcRisk = (newEntry?: string, newSl?: string, newSize?: string) => {
    if (isRiskFixed) return;
    const e = parseFloat(newEntry ?? entryPrice);
    const sl = parseFloat(newSl ?? stopLoss);
    const s = parseFloat(newSize ?? size);
    if (!isNaN(e) && !isNaN(sl) && !isNaN(s) && e > 0 && sl > 0 && s > 0) {
      const calculatedDollarRisk = Math.abs(e - sl) * s;
      if (calculatedDollarRisk > 0) {
        setRiskAmount(calculatedDollarRisk.toFixed(2));
        if (selectedAccount?.initialBalance) {
          const bal = parseFloat(selectedAccount.initialBalance);
          if (bal > 0) {
            setRiskPercentage(((calculatedDollarRisk / bal) * 100).toFixed(2));
          }
        }
      }
    }
  };

  async function handleSubmit(formData: FormData) {
    setLoading(true);

    formData.set('isHedge', isHedge ? 'true' : 'false');
    formData.set('riskPercentage', isHedge ? riskPercentage : '');
    formData.set('riskAmount', isHedge ? riskAmount : '');
    formData.set('frozenLoss', isHedge && hedgeTriggered && hedgeStatus === 'MANAGING' ? frozenLoss : (tradeToEdit?.frozenLoss ? String(tradeToEdit.frozenLoss) : ''));
    formData.set('hedgeTriggered', isHedge && hedgeTriggered ? 'true' : 'false');
    formData.set('hedgeStatus', isHedge ? (hedgeTriggered ? hedgeStatus : 'NOT_TRIGGERED') : '');
    formData.set('hedgePnl', isHedge && hedgeTriggered ? (hedgeStatus === 'MANAGING' ? '' : hedgePnl) : '');
    formData.set('hedgePnlPercent', isHedge && hedgeTriggered ? (hedgeStatus === 'MANAGING' ? '' : hedgePnlPercent) : '');
    
    if (isHedge && hedgeTriggered && hedgeStatus === 'MANAGING') {
      formData.delete('exitPrice');
    }
    
    if (tradeToEdit?.id) {
      formData.append('tradeId', String(tradeToEdit.id)); 
      formData.append('type', type); 
      await updateTrade(formData);
    } else {
      formData.append('userId', userId);
      formData.append('accountId', accountId.toString());
      formData.append('type', type);
      await createTrade(formData);
    }
    
    await refreshCurrentBalance();
    setLoading(false);
    onClose();
  }

  const isLong = type === 'LONG';

  return (
    <div className="w-full max-w-xl max-h-[92vh] overflow-y-auto console-panel bg-paper-2 border-rule-2 relative">
      {/* Header */}
      <div className="flex justify-between items-center px-6 py-4 border-b border-rule sticky top-0 bg-paper-2 z-20">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-medium text-ink">
              {tradeToEdit ? 'Editar o cerrar operación' : 'Registrar operación'}
            </h2>
            {isHedge && <span className="chip chip-cool">Modo cobertura</span>}
          </div>
          <p className="text-xs text-muted mt-0.5">
            {tradeToEdit
              ? 'Actualiza precios de salida o estado de cobertura'
              : 'Ingresa los parámetros de entrada y gestión'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 text-muted hover:text-ink rounded-pill hover:bg-paper transition-colors cursor-pointer"
          aria-label="Cerrar modal"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <form action={handleSubmit} className="p-6 space-y-4 text-xs">
        {/* 1. SELECTOR LONG / SHORT */}
        <div className="grid grid-cols-2 gap-1.5 p-1 bg-paper-3 rounded-pill border border-rule">
          <button
            type="button"
            onClick={() => setType('LONG')}
            className={`py-2 rounded-chip font-medium border transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              isLong
                ? 'bg-ok-soft text-ok border-ok'
                : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            <TrendingUp size={14} aria-hidden="true" /> Long (compra)
          </button>
          <button
            type="button"
            onClick={() => setType('SHORT')}
            className={`py-2 rounded-chip font-medium border transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
              !isLong
                ? 'bg-bad-soft text-bad border-bad'
                : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            <TrendingDown size={14} aria-hidden="true" /> Short (venta)
          </button>
        </div>

        {/* 2. TOGGLE MODO HEDGE */}
        <div
          onClick={() => setIsHedge(!isHedge)}
          className={`p-3.5 rounded-pill border cursor-pointer transition-colors flex items-center justify-between gap-3 ${
            isHedge
              ? 'bg-cool-soft border-cool'
              : 'bg-paper-3 border-rule hover:border-rule-2'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <Layers
              size={16}
              aria-hidden="true"
              className={isHedge ? 'text-cool shrink-0' : 'text-muted shrink-0'}
            />
            <div className="min-w-0">
              <p className="text-xs font-medium text-ink">
                Operar en modo cobertura (Hedge)
              </p>
              <p className="text-xs text-muted">
                {isHedge
                  ? 'Gestión con orden espejo contraria en lugar de stop loss directo'
                  : 'Activa para registrar cobertura, riesgo % y flotante pendiente'}
              </p>
            </div>
          </div>

          <span className={`chip shrink-0 ${isHedge ? 'chip-cool' : ''}`}>
            {isHedge ? 'Activo' : 'Inactivo'}
          </span>
        </div>

        {/* 3. PAR Y ESTRATEGIA */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="font-medium text-ink-2 mb-1 block">Par o instrumento</label>
            <input
              name="symbol"
              required
              defaultValue={tradeToEdit?.symbol ? String(tradeToEdit.symbol) : ''}
              placeholder="BTCUSDT, EURUSD, XAUUSD"
              className="console-input measured w-full px-3 py-2 uppercase"
            />
          </div>
          <div>
            <label className="font-medium text-ink-2 mb-1 block">Estrategia operativa</label>
            <select
              name="strategy"
              defaultValue={
                tradeToEdit?.strategy
                  ? String(tradeToEdit.strategy)
                  : isHedge
                    ? 'Hedge / Cobertura'
                    : ''
              }
              className="console-input w-full px-3 py-2 cursor-pointer"
            >
              <option value="">Seleccionar estrategia…</option>
              {STRATEGIES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* 4. PRECIO DE ENTRADA Y TAMAÑO */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="font-medium text-ink-2 mb-1 block">Precio de entrada</label>
            <input
              name="entryPrice"
              type="number"
              step="any"
              required
              value={entryPrice}
              onChange={(e) => {
                setEntryPrice(e.target.value);
                handleAutoCalcRisk(e.target.value, undefined, undefined);
              }}
              placeholder="0.0000"
              className="console-input measured w-full px-3 py-2"
            />
          </div>
          <div>
            <label className="font-medium text-ink-2 mb-1 block">
              Tamaño (lotes / contratos)
            </label>
            <input
              name="size"
              type="number"
              step="any"
              required
              value={size}
              onChange={(e) => {
                setSize(e.target.value);
                handleAutoCalcRisk(undefined, undefined, e.target.value);
              }}
              placeholder="0.10"
              className="console-input measured w-full px-3 py-2"
            />
          </div>
        </div>

        {/* 5. STOP LOSS Y TAKE PROFIT */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div>
            <label className="font-medium text-ink-2 mb-1 block">
              {isHedge ? 'Nivel cobertura / SL referencial' : 'Stop Loss (SL)'}
            </label>
            <input
              name="stopLoss"
              type="number"
              step="any"
              value={stopLoss}
              onChange={(e) => {
                setStopLoss(e.target.value);
                handleAutoCalcRisk(undefined, e.target.value, undefined);
              }}
              placeholder="Opcional"
              className="console-input measured w-full px-3 py-2"
            />
          </div>
          <div>
            <label className="font-medium text-ink-2 mb-1 block">Take Profit (TP)</label>
            <input
              name="takeProfit"
              type="number"
              step="any"
              defaultValue={tradeToEdit?.takeProfit ? String(tradeToEdit.takeProfit) : ''}
              placeholder="Opcional"
              className="console-input measured w-full px-3 py-2"
            />
          </div>
        </div>

        {/* BLOQUE HEDGE MODE */}
        {isHedge && (
          <div className="bg-paper-3 p-4 rounded-pill border border-rule space-y-4">
            <div className="flex items-center justify-between pb-2.5 border-b border-rule">
              <span className="font-medium text-ink flex items-center gap-1.5">
                <ShieldCheck size={14} className="text-cool" aria-hidden="true" />
                Gestión cuantitativa de riesgo
              </span>
              {riskAmount && (
                <span className="measured text-ok">Riesgo ${riskAmount}</span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-muted font-medium">Riesgo en cuenta (%)</label>
                  {isRiskFixed && (
                    <span className="chip chip-accent">
                      <Lock size={10} aria-hidden="true" /> Fijo
                    </span>
                  )}
                </div>
                <input
                  type="number"
                  step="any"
                  min="0"
                  placeholder="1.0"
                  value={riskPercentage}
                  readOnly={isRiskFixed}
                  onChange={(e) => !isRiskFixed && setRiskPercentage(e.target.value)}
                  className={`console-input measured w-full px-3 py-2 ${
                    isRiskFixed ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-muted font-medium">Riesgo en dinero (USD)</label>
                  {isRiskFixed && (
                    <span className="chip chip-accent">
                      <Lock size={10} aria-hidden="true" /> Fijo
                    </span>
                  )}
                </div>
                <input
                  type="number"
                  step="any"
                  min="0"
                  placeholder="100.00"
                  value={riskAmount}
                  readOnly={isRiskFixed}
                  onChange={(e) => !isRiskFixed && setRiskAmount(e.target.value)}
                  className={`console-input measured w-full px-3 py-2 ${
                    isRiskFixed ? 'opacity-60 cursor-not-allowed' : ''
                  }`}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="text-muted block font-medium">
                ¿Se ejecutó la orden de cobertura?
              </span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setHedgeTriggered(false)}
                  className={`py-2 px-3 rounded-pill font-medium border transition-colors cursor-pointer ${
                    !hedgeTriggered
                      ? 'bg-cool-soft text-cool border-cool'
                      : 'bg-paper-2 text-muted border-rule hover:text-ink'
                  }`}
                >
                  No, directo al TP
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHedgeTriggered(true);
                    if (!frozenLoss && riskAmount) setFrozenLoss(riskAmount);
                  }}
                  className={`py-2 px-3 rounded-pill font-medium border transition-colors cursor-pointer ${
                    hedgeTriggered
                      ? 'bg-accent-soft text-accent border-accent'
                      : 'bg-paper-2 text-muted border-rule hover:text-ink'
                  }`}
                >
                  Sí, cobertura activada
                </button>
              </div>
            </div>

            {hedgeTriggered && (
              <div className="space-y-3 pt-3 border-t border-rule">
                <div>
                  <span className="text-muted mb-1.5 block font-medium">
                    Estado de la cobertura
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setHedgeStatus('MANAGING');
                        if (!frozenLoss && riskAmount) setFrozenLoss(riskAmount);
                      }}
                      className={`py-2 px-2 rounded-chip font-medium border flex items-center justify-center gap-1 cursor-pointer transition-colors ${
                        hedgeStatus === 'MANAGING'
                          ? 'bg-accent-soft text-accent border-accent'
                          : 'bg-paper-2 text-muted border-rule hover:text-ink'
                      }`}
                    >
                      <Clock size={11} aria-hidden="true" /> Gestión
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setHedgeStatus('WIN');
                        if (hedgePnl && Number(hedgePnl) < 0) {
                          setHedgePnl(Math.abs(Number(hedgePnl)).toString());
                        }
                      }}
                      className={`py-2 px-2 rounded-chip font-medium border cursor-pointer transition-colors ${
                        hedgeStatus === 'WIN'
                          ? 'bg-ok-soft text-ok border-ok'
                          : 'bg-paper-2 text-muted border-rule hover:text-ink'
                      }`}
                    >
                      Ganada
                    </button>

                    <button
                      type="button"
                      onClick={() => setHedgeStatus('LOSS')}
                      className={`py-2 px-2 rounded-chip font-medium border cursor-pointer transition-colors ${
                        hedgeStatus === 'LOSS'
                          ? 'bg-bad-soft text-bad border-bad'
                          : 'bg-paper-2 text-muted border-rule hover:text-ink'
                      }`}
                    >
                      Perdida
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setHedgeStatus('BREAKEVEN');
                        setHedgePnl('0');
                        setHedgePnlPercent('0');
                      }}
                      className={`py-2 px-2 rounded-chip font-medium border cursor-pointer transition-colors ${
                        hedgeStatus === 'BREAKEVEN'
                          ? 'bg-accent-soft text-accent border-accent'
                          : 'bg-paper-2 text-muted border-rule hover:text-ink'
                      }`}
                    >
                      Breakeven
                    </button>
                  </div>
                </div>

                {hedgeStatus === 'MANAGING' ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="font-medium text-accent">Pérdida congelada (USD)</label>
                      <span className="measured text-bad">
                        -$
                        {frozenLoss && !isNaN(Number(frozenLoss.replace(',', '.')))
                          ? Math.abs(Number(frozenLoss.replace(',', '.'))).toFixed(2)
                          : '0.00'}
                      </span>
                    </div>
                    <p className="text-muted leading-relaxed">
                      Mientras permanezca en gestión, este flotante se descuenta preventivamente del saldo de la cuenta.
                    </p>
                    <input
                      type="number"
                      step="any"
                      min="0"
                      placeholder="Monto congelado en USD"
                      value={frozenLoss}
                      onChange={(e) => setFrozenLoss(e.target.value)}
                      className="console-input measured w-full px-3 py-2 border-accent"
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-muted mb-1 block font-medium">
                        PnL cobertura (USD)
                      </label>
                      <input
                        type="number"
                        step="any"
                        placeholder={
                          hedgeStatus === 'LOSS'
                            ? '-10.00'
                            : hedgeStatus === 'WIN'
                              ? '+15.00'
                              : '0.00'
                        }
                        value={hedgePnl}
                        onChange={(e) => {
                          const val = e.target.value;
                          setHedgePnl(val);
                          if (val && (!hedgePnlPercent || hedgePnlPercent === '')) {
                            const num = parseFloat(val.replace(',', '.'));
                            const rAmt = parseFloat(riskAmount.replace(',', '.'));
                            const rPct = parseFloat(riskPercentage.replace(',', '.'));
                            if (!isNaN(num) && !isNaN(rAmt) && !isNaN(rPct) && rAmt > 0) {
                              setHedgePnlPercent(((num / rAmt) * rPct).toFixed(2));
                            } else if (selectedAccount?.initialBalance) {
                              const bal = parseFloat(selectedAccount.initialBalance);
                              if (!isNaN(bal) && bal > 0 && !isNaN(num)) {
                                setHedgePnlPercent(((num / bal) * 100).toFixed(2));
                              }
                            }
                          }
                        }}
                        className="console-input measured w-full px-3 py-2"
                      />
                    </div>

                    <div>
                      <label className="text-muted mb-1 block font-medium">
                        PnL cobertura (%)
                      </label>
                      <input
                        type="number"
                        step="any"
                        placeholder={
                          hedgeStatus === 'LOSS' ? '-1.0' : hedgeStatus === 'WIN' ? '+1.5' : '0.0'
                        }
                        value={hedgePnlPercent}
                        onChange={(e) => {
                          const val = e.target.value;
                          setHedgePnlPercent(val);
                          if (val && (!hedgePnl || hedgePnl === '')) {
                            const num = parseFloat(val.replace(',', '.'));
                            const rAmt = parseFloat(riskAmount.replace(',', '.'));
                            const rPct = parseFloat(riskPercentage.replace(',', '.'));
                            if (!isNaN(num) && !isNaN(rAmt) && !isNaN(rPct) && rPct > 0) {
                              setHedgePnl(((num / rPct) * rAmt).toFixed(2));
                            } else if (selectedAccount?.initialBalance) {
                              const bal = parseFloat(selectedAccount.initialBalance);
                              if (!isNaN(bal) && bal > 0 && !isNaN(num)) {
                                setHedgePnl((bal * (num / 100)).toFixed(2));
                              }
                            }
                          }
                        }}
                        className="console-input measured w-full px-3 py-2"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 6. EXIT PRICE */}
        <div className="pt-2 border-t border-rule space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="font-medium text-cool">Precio de salida (cierre)</label>
            <span className="text-muted">
              {hedgeStatus === 'MANAGING' && hedgeTriggered
                ? 'En gestión activa (dejar vacío)'
                : 'Dejar vacío si continúa abierta'}
            </span>
          </div>
          <input
            name="exitPrice"
            type="number"
            step="any"
            defaultValue={
              hedgeStatus === 'MANAGING' && hedgeTriggered
                ? ''
                : tradeToEdit?.exitPrice
                  ? String(tradeToEdit.exitPrice)
                  : ''
            }
            placeholder={
              hedgeStatus === 'MANAGING' && hedgeTriggered
                ? 'Operación en gestión (dejar vacío)'
                : '0.0000'
            }
            className="console-input measured w-full px-3 py-2"
          />
        </div>

        {/* BOTONES */}
        <div className="pt-3 border-t border-rule flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn-quiet">
            Cancelar
          </button>
          <button type="submit" disabled={loading} className="btn-primary">
            {loading ? (
              <Loader2 className="animate-spin" size={15} aria-hidden="true" />
            ) : tradeToEdit ? (
              'Guardar cambios'
            ) : isLong ? (
              'Registrar Long'
            ) : (
              'Registrar Short'
            )}
          </button>
        </div>
      </form>
    </div>
  );
}

export function TradeModal({
  userId,
  accountId,
  isOpen,
  onClose,
  tradeToEdit,
}: TradeModalProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[400] flex items-center justify-center bg-paper-3/85 p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div onClick={(e) => e.stopPropagation()} className="w-full max-w-xl">
        <TradeModalForm
          key={tradeToEdit?.id ? String(tradeToEdit.id) : 'new-trade'}
          userId={userId}
          accountId={accountId}
          onClose={onClose}
          tradeToEdit={tradeToEdit}
        />
      </div>
    </div>
  );
}