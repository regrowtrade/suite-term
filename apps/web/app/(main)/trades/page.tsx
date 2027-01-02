// app/(main)/trades/page.tsx
'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/app/hooks/useAuth';
import { useAccount } from '@/app/context/AccountContext';
import { getTrades, deleteTrade, getStats, getHedgeStats } from '@/app/actions';
import { exportStatisticsCSV, exportStatisticsExcel } from '@/app/lib/exportCsv';
import { TradeModal, TradeRecord } from '@/components/TradeModal';
import { DeleteTradeModal } from '@/components/DeleteTradeModal';
import { TradeDetailDrawer } from '@/components/TradeDetailDrawer';
import { TableRowSkeleton, Skeleton } from '@/components/ui/Skeleton';
import {
  Plus,
  Trash2,
  Search,
  Pencil,
  Filter,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Clock,
  Download,
  FileSpreadsheet,
  X,
  Bot,
  Eye,
} from 'lucide-react';

interface TradeRow {
  entryBalance?: string;
  id: number;
  symbol: string;
  type: string;
  source?: string | null;
  entryDate: string | Date;
  exitDate?: string | Date | null;
  entryPrice: string | number;
  exitPrice?: string | number | null;
  size: string | number;
  stopLoss?: string | number | null;
  takeProfit?: string | number | null;
  strategy?: string | null;
  notes?: string | null;
  tags?: string | null;
  pnl?: string | number | null;
  rebuyCount?: number | null;
  commission?: string | number | null;
  isHedge?: boolean | null;
  hedgeTriggered?: boolean | null;
  hedgeStatus?: string | null;
  riskPercentage?: string | number | null;
  riskAmount?: string | number | null;
  frozenLoss?: string | number | null;
  hedgePnl?: string | number | null;
  hedgePnlPercent?: string | number | null;
}

function formatTradeDuration(entryDateStr: string | Date, exitDateStr?: string | Date | null) {
  if (!entryDateStr) return { text: '—', isOpen: false };
  const start = new Date(entryDateStr).getTime();
  if (isNaN(start)) return { text: '—', isOpen: false };

  const isClosed = Boolean(exitDateStr);
  const end = isClosed ? new Date(exitDateStr!).getTime() : Date.now();
  const diffMs = Math.max(0, end - start);

  const totalMinutes = Math.floor(diffMs / (1000 * 60));
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;

  let text = '';
  if (days > 0) text = `${days}d ${hours}h`;
  else if (hours > 0) text = `${hours}h ${minutes}m`;
  else if (minutes > 0) text = `${minutes}m`;
  else text = '< 1m';

  return { text, isOpen: !isClosed };
}

function getHedgeStatusChip(trade: TradeRow) {
  if (!trade.isHedge || !trade.hedgeTriggered || trade.hedgeStatus === 'NOT_TRIGGERED') {
    return <span className="chip">Sin cobertura</span>;
  }
  if (trade.hedgeStatus === 'WIN') {
    return <span className="chip chip-ok">Ganada</span>;
  }
  if (trade.hedgeStatus === 'LOSS') {
    return <span className="chip chip-bad">Perdida</span>;
  }
  if (trade.hedgeStatus === 'BREAKEVEN') {
    return <span className="chip chip-accent">Breakeven</span>;
  }
  if (trade.hedgeStatus === 'MANAGING') {
    return (
      <span className="chip chip-accent">
        <Clock size={10} aria-hidden="true" /> En gestión
      </span>
    );
  }
  return <span className="chip">Sin cobertura</span>;
}

function getTradeRiskMetrics(trade: TradeRow, initialBalanceStr?: string) {
  const initialBalance = initialBalanceStr ? parseFloat(initialBalanceStr) : 0;

  let initPct = '—';
  if (trade.riskPercentage && !isNaN(parseFloat(String(trade.riskPercentage)))) {
    initPct = `${parseFloat(String(trade.riskPercentage)).toFixed(2)}%`;
  } else if (trade.stopLoss && trade.entryPrice && trade.size && initialBalance > 0) {
    const autoRisk =
      Math.abs(parseFloat(String(trade.entryPrice)) - parseFloat(String(trade.stopLoss))) *
      parseFloat(String(trade.size));
    if (!isNaN(autoRisk) && autoRisk > 0) {
      initPct = `${((autoRisk / initialBalance) * 100).toFixed(2)}%`;
    }
  }

  let initDollar = '—';
  if (trade.riskAmount && !isNaN(parseFloat(String(trade.riskAmount)))) {
    initDollar = `$${parseFloat(String(trade.riskAmount)).toFixed(2)}`;
  } else if (trade.stopLoss && trade.entryPrice && trade.size) {
    const autoRisk =
      Math.abs(parseFloat(String(trade.entryPrice)) - parseFloat(String(trade.stopLoss))) *
      parseFloat(String(trade.size));
    if (!isNaN(autoRisk) && autoRisk > 0) {
      initDollar = `$${autoRisk.toFixed(2)}`;
    }
  }

  let finalPct = '—';
  let finalDollar = '—';
  let finalTone = 'text-muted';

  if (trade.isHedge) {
    if (trade.hedgeTriggered && trade.hedgeStatus === 'WIN') {
      finalPct = '0.00%';
      finalDollar =
        trade.hedgePnl && Number(trade.hedgePnl) > 0
          ? `+$${Number(trade.hedgePnl).toFixed(2)}`
          : '$0.00';
      finalTone = 'text-ok';
    } else if (trade.hedgeTriggered && trade.hedgeStatus === 'BREAKEVEN') {
      finalPct = '0.00%';
      finalDollar = '$0.00';
      finalTone = 'text-accent';
    } else if (trade.hedgeTriggered && trade.hedgeStatus === 'LOSS') {
      let lostPctVal = 0;
      if (trade.hedgePnlPercent && !isNaN(parseFloat(String(trade.hedgePnlPercent)))) {
        lostPctVal = Math.abs(parseFloat(String(trade.hedgePnlPercent)));
      } else if (
        trade.hedgePnl &&
        trade.riskAmount &&
        trade.riskPercentage &&
        parseFloat(String(trade.riskAmount)) > 0
      ) {
        lostPctVal =
          (Math.abs(parseFloat(String(trade.hedgePnl))) / parseFloat(String(trade.riskAmount))) *
          parseFloat(String(trade.riskPercentage));
      } else if (trade.riskPercentage) {
        lostPctVal = parseFloat(String(trade.riskPercentage));
      }
      finalPct = `-${lostPctVal.toFixed(2)}%`;

      const lostDollarVal = trade.hedgePnl
        ? Math.abs(parseFloat(String(trade.hedgePnl)))
        : trade.riskAmount
          ? Math.abs(parseFloat(String(trade.riskAmount)))
          : 0;
      finalDollar = `-$${lostDollarVal.toFixed(2)}`;
      finalTone = 'text-bad';
    } else if (trade.hedgeTriggered && trade.hedgeStatus === 'MANAGING') {
      finalPct = trade.riskPercentage
        ? `-${parseFloat(String(trade.riskPercentage)).toFixed(2)}%`
        : '—';
      const fl = trade.frozenLoss
        ? parseFloat(String(trade.frozenLoss))
        : trade.riskAmount
          ? parseFloat(String(trade.riskAmount))
          : 0;
      finalDollar = fl > 0 ? `-$${fl.toFixed(2)}` : '—';
      finalTone = 'text-accent';
    } else if (trade.pnl !== null && trade.pnl !== undefined) {
      const pnlNum = parseFloat(String(trade.pnl));
      if (pnlNum >= 0) {
        finalPct = '0.00%';
        finalDollar = '$0.00';
        finalTone = 'text-ok';
      } else {
        const lossDollar = Math.abs(pnlNum);
        finalDollar = `-$${lossDollar.toFixed(2)}`;
        if (initialBalance > 0) {
          finalPct = `-${((lossDollar / initialBalance) * 100).toFixed(2)}%`;
        } else if (trade.riskPercentage) {
          finalPct = `-${parseFloat(String(trade.riskPercentage)).toFixed(2)}%`;
        }
        finalTone = 'text-bad';
      }
    }
  } else if (trade.pnl !== null && trade.pnl !== undefined) {
    const pnlNum = parseFloat(String(trade.pnl));
    if (pnlNum >= 0) {
      finalPct = '0.00%';
      finalDollar = '$0.00';
      finalTone = 'text-ok';
    } else {
      const lossDollar = Math.abs(pnlNum);
      finalDollar = `-$${lossDollar.toFixed(2)}`;
      if (initialBalance > 0) {
        finalPct = `-${((lossDollar / initialBalance) * 100).toFixed(2)}%`;
      } else if (trade.riskPercentage) {
        finalPct = `-${parseFloat(String(trade.riskPercentage)).toFixed(2)}%`;
      }
      finalTone = 'text-bad';
    }
  }

  return { initPct, initDollar, finalPct, finalDollar, finalTone };
}

export default function TradesPage() {
  const { user } = useAuth();
  const { selectedAccount, isLoading: isAccountLoading, refreshCurrentBalance } = useAccount();

  const [trades, setTrades] = useState<TradeRow[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [tradeToEdit, setTradeToEdit] = useState<TradeRecord | null>(null);
  const [selectedDetailTrade, setSelectedDetailTrade] = useState<TradeRow | null>(null);

  const [tradeToDelete, setTradeToDelete] = useState<number | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const [loadingData, setLoadingData] = useState(true);
  const [isExporting, setIsExporting] = useState(false);

  const [searchTerm, setSearchTerm] = useState('');
  const [filterType, setFilterType] = useState('ALL');
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  const loadTrades = useCallback(async (userId: string, accountId: number) => {
    setLoadingData(true);
    const { success, data } = await getTrades(userId, accountId);
    if (success && data) setTrades(data as TradeRow[]);
    else setTrades([]);
    setLoadingData(false);
  }, []);

  useEffect(() => {
    if (user && selectedAccount) {
      queueMicrotask(() => {
        void loadTrades(user.id, selectedAccount.id);
      });
    }
  }, [user, selectedAccount, loadTrades]);

  async function confirmDelete() {
    if (!tradeToDelete || !user || !selectedAccount) return;
    setIsDeleting(true);
    await deleteTrade(tradeToDelete);
    await Promise.all([loadTrades(user.id, selectedAccount.id), refreshCurrentBalance()]);
    setIsDeleting(false);
    setTradeToDelete(null);
  }

  function handleEdit(trade: TradeRow) {
    setTradeToEdit(trade as unknown as TradeRecord);
    setIsModalOpen(true);
  }

  function handleCreate() {
    setTradeToEdit(null);
    setIsModalOpen(true);
  }

  async function handleDownloadExcel() {
    if (!user || !selectedAccount || isExporting) return;
    setIsExporting(true);
    try {
      const [statsRes, hedgeRes] = await Promise.all([
        getStats(user.id, selectedAccount.id),
        getHedgeStats(user.id, selectedAccount.id),
      ]);
      await exportStatisticsExcel({
        accountName: selectedAccount.name,
        stats: statsRes.success ? (statsRes.data as never) : null,
        hedgeData: hedgeRes.success ? (hedgeRes.data as never) : null,
        trades: trades as never,
      });
    } catch (err) {
      console.error('Error exporting Excel:', err);
      exportStatisticsCSV({
        accountName: selectedAccount.name,
        trades: trades as never,
      });
    } finally {
      setIsExporting(false);
    }
  }

  async function handleDownloadCSV() {
    if (!user || !selectedAccount || isExporting) return;
    setIsExporting(true);
    try {
      const [statsRes, hedgeRes] = await Promise.all([
        getStats(user.id, selectedAccount.id),
        getHedgeStats(user.id, selectedAccount.id),
      ]);
      exportStatisticsCSV({
        accountName: selectedAccount.name,
        stats: statsRes.success ? (statsRes.data as never) : null,
        hedgeData: hedgeRes.success ? (hedgeRes.data as never) : null,
        trades: trades as never,
      });
    } catch (err) {
      console.error('Error exporting CSV:', err);
      exportStatisticsCSV({
        accountName: selectedAccount.name,
        trades: trades as never,
      });
    } finally {
      setIsExporting(false);
    }
  }

  const filteredTrades = trades.filter((trade) => {
    const matchesSearch =
      trade.symbol?.toLowerCase().includes(searchTerm.toLowerCase()) ||
      trade.strategy?.toLowerCase().includes(searchTerm.toLowerCase());

    let matchesType = true;
    if (filterType === 'LONG') matchesType = trade.type === 'LONG';
    else if (filterType === 'SHORT') matchesType = trade.type === 'SHORT';
    else if (filterType === 'HEDGE') matchesType = Boolean(trade.isHedge);
    else if (filterType === 'HEDGE_MANAGING')
      matchesType =
        Boolean(trade.isHedge) &&
        Boolean(trade.hedgeTriggered) &&
        trade.hedgeStatus === 'MANAGING';
    else if (filterType === 'HEDGE_NO_TRIGGER')
      matchesType =
        Boolean(trade.isHedge) && (!trade.hedgeTriggered || trade.hedgeStatus === 'NOT_TRIGGERED');
    else if (filterType === 'HEDGE_WIN')
      matchesType = Boolean(trade.isHedge) && trade.hedgeStatus === 'WIN';
    else if (filterType === 'HEDGE_LOSS')
      matchesType = Boolean(trade.isHedge) && trade.hedgeStatus === 'LOSS';
    else if (filterType === 'HEDGE_BE')
      matchesType = Boolean(trade.isHedge) && trade.hedgeStatus === 'BREAKEVEN';

    return matchesSearch && matchesType;
  });

  const totalHedgeCount = trades.filter((t) => t.isHedge).length;
  const managingHedgeCount = trades.filter(
    (t) => t.isHedge && t.hedgeTriggered && t.hedgeStatus === 'MANAGING'
  ).length;
  const noHedgeCount = trades.filter(
    (t) => t.isHedge && (!t.hedgeTriggered || t.hedgeStatus === 'NOT_TRIGGERED')
  ).length;
  const winHedgeCount = trades.filter((t) => t.isHedge && t.hedgeStatus === 'WIN').length;
  const lossHedgeCount = trades.filter((t) => t.isHedge && t.hedgeStatus === 'LOSS').length;
  const beHedgeCount = trades.filter((t) => t.isHedge && t.hedgeStatus === 'BREAKEVEN').length;

  const longsCount = trades.filter((t) => t.type === 'LONG').length;
  const shortsCount = trades.filter((t) => t.type === 'SHORT').length;

  const totalPages = Math.ceil(filteredTrades.length / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentTrades = filteredTrades.slice(startIndex, startIndex + itemsPerPage);

  if (isAccountLoading || !selectedAccount) {
    return (
      <div className="space-y-4 pb-12">
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-[420px] w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-12">
      {/* HEADER + ACTIONS */}
      <div className="console-panel p-5 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-medium text-ink">
            Bitácora de operaciones <span className="text-muted text-lg">({selectedAccount.name})</span>
          </h1>
          <p className="text-xs text-muted">
            Registro cronológico, estado de coberturas y revisión de cada cierre.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleDownloadExcel}
            disabled={isExporting}
            className="btn-quiet"
            title="Descargar reporte en Excel (.xlsx)"
          >
            {isExporting ? (
              <Loader2 size={14} className="animate-spin text-cool" aria-hidden="true" />
            ) : (
              <FileSpreadsheet size={14} className="text-ok" aria-hidden="true" />
            )}
            <span>{isExporting ? 'Generando…' : 'Excel (.xlsx)'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadCSV}
            disabled={isExporting}
            className="btn-quiet"
            title="Descargar formato CSV"
          >
            <Download size={14} aria-hidden="true" />
            <span>CSV</span>
          </button>

          <button type="button" onClick={handleCreate} className="btn-primary">
            <Plus size={15} aria-hidden="true" />
            <span>Nuevo trade</span>
          </button>
        </div>
      </div>

      {/* JOINED QUICK STATS */}
      <div className="console-panels grid-cols-2 sm:grid-cols-4">
        <div className="px-4 py-3 flex items-center justify-between">
          <span className="text-xs text-muted">Operaciones</span>
          <span className="measured text-sm text-ink">{trades.length}</span>
        </div>
        <div className="px-4 py-3 flex items-center justify-between">
          <span className="text-xs text-muted">Long / Short</span>
          <span className="measured text-xs">
            <span className="text-ok">{longsCount}L</span>
            <span className="text-rule-2 mx-1">/</span>
            <span className="text-bad">{shortsCount}S</span>
          </span>
        </div>
        <div className="px-4 py-3 flex items-center justify-between">
          <span className="text-xs text-muted">Modo cobertura</span>
          <span className="measured text-sm text-cool">{totalHedgeCount}</span>
        </div>
        <div className="px-4 py-3 flex items-center justify-between">
          <span className="text-xs text-muted">En gestión</span>
          <span className={`measured text-sm ${managingHedgeCount > 0 ? 'text-accent' : 'text-muted'}`}>
            {managingHedgeCount}
          </span>
        </div>
      </div>

      {/* FILTER BAR + HEDGE CHIPS */}
      <div className="console-panel p-3.5 space-y-3">
        <div className="flex flex-col md:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search
              className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
              size={15}
              aria-hidden="true"
            />
            <input
              type="text"
              aria-label="Buscar por símbolo o estrategia"
              placeholder="Buscar por símbolo o estrategia (BTC, Scalping)..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setCurrentPage(1);
              }}
              className="console-input w-full pl-9 pr-8 py-2"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setCurrentPage(1);
                }}
                aria-label="Limpiar búsqueda"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-ink p-1 cursor-pointer"
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="relative min-w-[220px]">
            <Filter
              className="absolute left-3 top-1/2 -translate-y-1/2 text-muted"
              size={14}
              aria-hidden="true"
            />
            <select
              aria-label="Filtrar operaciones"
              value={filterType}
              onChange={(e) => {
                setFilterType(e.target.value);
                setCurrentPage(1);
              }}
              className="console-input w-full pl-9 pr-4 py-2 appearance-none cursor-pointer"
            >
              <option value="ALL">Todas las operaciones</option>
              <option value="LONG">Solo Long</option>
              <option value="SHORT">Solo Short</option>
              <option value="HEDGE">Modo cobertura (todos)</option>
              <option value="HEDGE_MANAGING">Cobertura en gestión ({managingHedgeCount})</option>
              <option value="HEDGE_NO_TRIGGER">Cobertura sin activar</option>
              <option value="HEDGE_WIN">Cobertura ganadas</option>
              <option value="HEDGE_LOSS">Cobertura perdidas</option>
              <option value="HEDGE_BE">Cobertura breakeven</option>
            </select>
          </div>
        </div>

        {totalHedgeCount > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-rule text-xs">
            <span className="text-muted mr-1">Filtros Hedge</span>
            {[
              { id: 'HEDGE', label: `Total (${totalHedgeCount})`, activeClass: 'chip-cool' },
              { id: 'HEDGE_MANAGING', label: `En gestión (${managingHedgeCount})`, activeClass: 'chip-accent' },
              { id: 'HEDGE_NO_TRIGGER', label: `Sin activar (${noHedgeCount})`, activeClass: 'chip-cool' },
              { id: 'HEDGE_WIN', label: `Ganadas (${winHedgeCount})`, activeClass: 'chip-ok' },
              { id: 'HEDGE_LOSS', label: `Perdidas (${lossHedgeCount})`, activeClass: 'chip-bad' },
              { id: 'HEDGE_BE', label: `Breakeven (${beHedgeCount})`, activeClass: 'chip-accent' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setFilterType(item.id);
                  setCurrentPage(1);
                }}
                className={`chip cursor-pointer transition-colors ${
                  filterType === item.id ? item.activeClass : 'hover:border-rule-2 hover:text-ink'
                }`}
              >
                {item.label}
              </button>
            ))}
            {filterType.startsWith('HEDGE') && (
              <button
                type="button"
                onClick={() => {
                  setFilterType('ALL');
                  setCurrentPage(1);
                }}
                className="ml-auto console-link text-xs cursor-pointer"
              >
                Ver todas
              </button>
            )}
          </div>
        )}
      </div>

      {/* FULL-WIDTH LEDGER TABLE (Sentence-case headers, horizontal rules, diff rows) */}
      <div className="console-panel overflow-hidden">
        <div className="px-4 py-2.5 bg-paper-3 border-b border-rule flex items-center justify-between text-xs text-muted">
          <span>
            Mostrando <strong className="measured font-normal text-ink">{filteredTrades.length}</strong> operaciones
          </span>
          <span className="hidden sm:inline">Clic en cualquier fila para abrir el historial y notas</span>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full min-w-[1260px] text-left text-xs">
            <thead className="bg-paper-2 text-muted border-b border-rule">
              <tr>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Fecha</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Activo</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Dirección</th>
                <th className="px-4 py-3 font-medium text-right whitespace-nowrap">Entrada</th>
                <th className="px-4 py-3 font-medium text-right whitespace-nowrap">Tamaño</th>
                <th className="px-4 py-3 font-medium text-right whitespace-nowrap">Salida</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Estrategia</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Estado</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Riesgo (Ini / Fin)</th>
                <th className="px-4 py-3 font-medium text-right whitespace-nowrap">PnL neto</th>
                <th className="px-4 py-3 font-medium whitespace-nowrap">Duración</th>
                <th className="px-4 py-3 font-medium text-center sticky right-0 bg-paper-2 border-l border-rule whitespace-nowrap">
                  Acciones
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {loadingData ? (
                <>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <TableRowSkeleton key={i} cols={12} />
                  ))}
                </>
              ) : currentTrades.length === 0 ? (
                <tr>
                  <td colSpan={12} className="px-6 py-14 text-center space-y-3">
                    <p className="text-sm font-medium text-ink">
                      {searchTerm || filterType !== 'ALL'
                        ? 'No hay operaciones que coincidan con tus filtros.'
                        : 'Aún no hay operaciones registradas en esta cuenta.'}
                    </p>
                    <button type="button" onClick={handleCreate} className="btn-primary">
                      <Plus size={14} aria-hidden="true" /> Registrar primera operación
                    </button>
                  </td>
                </tr>
              ) : (
                currentTrades.map((trade) => {
                  const isLong = trade.type === 'LONG';
                  const isManaging =
                    trade.hedgeStatus === 'MANAGING' && trade.isHedge && trade.hedgeTriggered;
                  const risk = getTradeRiskMetrics(trade, trade.entryBalance);
                  const duration = formatTradeDuration(trade.entryDate, trade.exitDate);
                  const numericPnl =
                    trade.pnl !== null && trade.pnl !== undefined ? Number(trade.pnl) : null;
                  const rowBg =
                    numericPnl !== null && numericPnl > 0
                      ? 'bg-ok-soft/45'
                      : numericPnl !== null && numericPnl < 0
                        ? 'bg-bad-soft/45'
                        : 'bg-paper-2';

                  return (
                    <tr
                      key={trade.id}
                      onClick={() => setSelectedDetailTrade(trade)}
                      className={`${rowBg} hover:bg-paper transition-colors cursor-pointer group`}
                    >
                      <td className="px-4 py-3 measured text-muted whitespace-nowrap">
                        {new Date(trade.entryDate).toLocaleDateString(undefined, {
                          year: 'numeric',
                          month: 'short',
                          day: 'numeric',
                        })}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="measured text-ink">{trade.symbol}</span>
                          {trade.source === 'BINANCE_BOT' && (
                            <span
                              className="chip chip-cool"
                              title="Sincronizado desde Binance"
                            >
                              <Bot size={10} aria-hidden="true" /> Bot
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`chip ${isLong ? 'chip-ok' : 'chip-bad'}`}>
                          {isLong ? 'Long' : 'Short'}
                        </span>
                      </td>

                      <td className="px-4 py-3 measured text-right text-ink whitespace-nowrap">
                        ${Number(trade.entryPrice).toFixed(4)}
                      </td>

                      <td className="px-4 py-3 measured text-right text-ink-2 whitespace-nowrap">
                        {Number(trade.size).toFixed(3)}
                      </td>

                      <td className="px-4 py-3 measured text-right text-ink-2 whitespace-nowrap">
                        {trade.exitPrice ? `$${Number(trade.exitPrice).toFixed(4)}` : 'Abierta'}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span className="text-ink-2">{trade.strategy || '—'}</span>
                          {trade.isHedge && <span className="chip chip-cool">Hedge</span>}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        {getHedgeStatusChip(trade)}
                      </td>

                      <td className="px-4 py-3 measured whitespace-nowrap">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-muted">
                            {risk.initPct} / {risk.initDollar}
                          </span>
                          <span className={risk.finalTone}>
                            {risk.finalPct} / {risk.finalDollar}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3 measured text-right whitespace-nowrap">
                        {isManaging ? (
                          <span className="text-accent">
                            -$
                            {trade.frozenLoss && !isNaN(Number(trade.frozenLoss))
                              ? Number(trade.frozenLoss).toFixed(2)
                              : '0.00'}
                          </span>
                        ) : numericPnl !== null ? (
                          <span
                            className={
                              numericPnl > 0
                                ? 'text-ok'
                                : numericPnl < 0
                                  ? 'text-bad'
                                  : 'text-muted'
                            }
                          >
                            {numericPnl > 0 ? '+' : ''}${numericPnl.toFixed(2)}
                          </span>
                        ) : trade.isHedge &&
                          trade.hedgeTriggered &&
                          ['WIN', 'LOSS', 'BREAKEVEN'].includes(trade.hedgeStatus || '') &&
                          trade.hedgePnl ? (
                          <span
                            className={
                              Number(trade.hedgePnl) > 0
                                ? 'text-ok'
                                : Number(trade.hedgePnl) < 0
                                  ? 'text-bad'
                                  : 'text-muted'
                            }
                          >
                            {Number(trade.hedgePnl) > 0 ? '+' : ''}$
                            {Number(trade.hedgePnl).toFixed(2)}
                          </span>
                        ) : (
                          <span className="text-muted">En curso</span>
                        )}
                      </td>

                      <td className="px-4 py-3 measured whitespace-nowrap">
                        <span className={duration.isOpen ? 'text-accent' : 'text-ink-2'}>
                          {duration.text}
                        </span>
                      </td>

                      <td
                        onClick={(e) => e.stopPropagation()}
                        className="px-3 py-3 text-center whitespace-nowrap sticky right-0 bg-paper-2 group-hover:bg-paper border-l border-rule"
                      >
                        <div className="flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => setSelectedDetailTrade(trade)}
                            className="p-1.5 text-muted hover:text-ink hover:bg-paper-3 rounded-chip transition-colors cursor-pointer"
                            title="Ver historial y notas"
                            aria-label="Ver historial y notas"
                          >
                            <Eye size={14} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleEdit(trade)}
                            className="p-1.5 text-muted hover:text-cool hover:bg-paper-3 rounded-chip transition-colors cursor-pointer"
                            title="Editar operación"
                            aria-label="Editar operación"
                          >
                            <Pencil size={14} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setTradeToDelete(trade.id)}
                            className="p-1.5 text-muted hover:text-bad hover:bg-bad-soft rounded-chip transition-colors cursor-pointer"
                            title="Eliminar operación"
                            aria-label="Eliminar operación"
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* PAGINATION */}
        {totalPages > 1 && (
          <div className="bg-paper-3 border-t border-rule px-4 py-3 flex items-center justify-between text-xs">
            <span className="text-muted">
              Mostrando <span className="measured text-ink">{startIndex + 1}</span> a{' '}
              <span className="measured text-ink">
                {Math.min(startIndex + itemsPerPage, filteredTrades.length)}
              </span>{' '}
              de <span className="measured text-ink">{filteredTrades.length}</span>
            </span>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                aria-label="Página anterior"
                className="btn-quiet min-h-[30px] px-2"
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>

              <span className="measured text-muted">
                {currentPage} / {totalPages}
              </span>

              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                aria-label="Siguiente página"
                className="btn-quiet min-h-[30px] px-2"
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>

      {user && selectedAccount && (
        <>
          <TradeModal
            userId={user.id}
            accountId={selectedAccount.id}
            isOpen={isModalOpen}
            onClose={() => {
              setIsModalOpen(false);
              void loadTrades(user.id, selectedAccount.id);
            }}
            tradeToEdit={tradeToEdit}
          />

          <DeleteTradeModal
            isOpen={tradeToDelete !== null}
            onClose={() => setTradeToDelete(null)}
            onConfirm={confirmDelete}
            isDeleting={isDeleting}
          />

          <TradeDetailDrawer
            trade={selectedDetailTrade}
            onClose={() => setSelectedDetailTrade(null)}
            onSaved={() => void loadTrades(user.id, selectedAccount.id)}
          />
        </>
      )}
    </div>
  );
}
