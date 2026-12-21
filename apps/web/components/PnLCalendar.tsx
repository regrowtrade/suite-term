'use client';

import { useState } from 'react';
import {
  format,
  startOfMonth,
  endOfMonth,
  startOfWeek,
  endOfWeek,
  eachDayOfInterval,
  isSameMonth,
  isSameDay,
  addMonths,
  subMonths,
} from 'date-fns';
import { es } from 'date-fns/locale';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

interface DayData {
  date: string;
  pnl: number;
}

interface PnLCalendarProps {
  data: DayData[];
}

function formatPnlWithDecimals(val: number) {
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  const formattedAbs = Math.abs(val).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}$${formattedAbs}`;
}

export function PnLCalendar({ data }: PnLCalendarProps) {
  const [currentMonth, setCurrentMonth] = useState(new Date());

  const monthStart = startOfMonth(currentMonth);
  const monthEnd = endOfMonth(monthStart);
  const startDate = startOfWeek(monthStart, { weekStartsOn: 1 });
  const endDate = endOfWeek(monthEnd, { weekStartsOn: 1 });

  const calendarDays = eachDayOfInterval({
    start: startDate,
    end: endDate,
  });

  const weekDays = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

  const getDayData = (day: Date) => {
    const dateKey = format(day, 'yyyy-MM-dd');
    return data.find((d) => d.date === dateKey);
  };

  const nextMonth = () => setCurrentMonth(addMonths(currentMonth, 1));
  const prevMonth = () => setCurrentMonth(subMonths(currentMonth, 1));
  const goToday = () => setCurrentMonth(new Date());
  const today = new Date();

  const currentMonthDays = data.filter((d) => {
    const itemDate = new Date(d.date + 'T00:00:00');
    return isSameMonth(itemDate, currentMonth);
  });

  const monthTotalPnL = currentMonthDays.reduce((acc, curr) => acc + (Number(curr.pnl) || 0), 0);
  const greenDaysCount = currentMonthDays.filter((d) => d.pnl > 0).length;
  const redDaysCount = currentMonthDays.filter((d) => d.pnl < 0).length;

  return (
    <Tooltip.Provider delayDuration={800}>
      <div className="console-panel overflow-hidden">
        {/* HEADER */}
        <div className="px-5 py-4 border-b border-rule flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-medium text-ink capitalize">
              {format(currentMonth, 'MMMM yyyy', { locale: es })}
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Distribución de PnL diario y consistencia operativa
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="chip">
              PnL mes{' '}
              <strong
                className={`measured font-normal ${
                  monthTotalPnL > 0 ? 'text-ok' : monthTotalPnL < 0 ? 'text-bad' : 'text-ink-2'
                }`}
              >
                {monthTotalPnL > 0 ? '+' : ''}$
                {monthTotalPnL.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </strong>
            </span>

            <span className="chip measured">
              <span className="text-ok">{greenDaysCount}W</span>
              <span className="text-rule-2">/</span>
              <span className="text-bad">{redDaysCount}L</span>
            </span>

            <div className="flex items-center gap-1 bg-paper-3 p-1 rounded-pill border border-rule">
              <button
                type="button"
                onClick={prevMonth}
                className="p-1 hover:bg-paper-2 rounded-chip text-muted hover:text-ink transition-colors cursor-pointer"
                title="Mes anterior"
                aria-label="Mes anterior"
              >
                <ChevronLeft size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={goToday}
                className="px-2 py-0.5 text-xs font-medium text-ink-2 hover:text-ink hover:bg-paper-2 rounded-chip transition-colors cursor-pointer"
              >
                Hoy
              </button>
              <button
                type="button"
                onClick={nextMonth}
                className="p-1 hover:bg-paper-2 rounded-chip text-muted hover:text-ink transition-colors cursor-pointer"
                title="Siguiente mes"
                aria-label="Siguiente mes"
              >
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {/* CALENDAR GRID (1px seams, zero nested rounded-xl shadow boxes) */}
        <div className="bg-paper-3">
          <div className="grid grid-cols-7 border-b border-rule bg-paper-2">
            {weekDays.map((day) => (
              <div
                key={day}
                className="text-center text-xs font-medium text-muted py-2"
              >
                {day}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-[1px] bg-rule">
            {calendarDays.map((day) => {
              const dayData = getDayData(day);
              const pnl = dayData ? Number(dayData.pnl) : 0;
              const hasTrade = !!dayData;
              const isCurrentMonth = isSameMonth(day, monthStart);
              const isToday = isSameDay(day, today);

              let cellBg = 'bg-paper-3';
              let dateTone = 'text-muted';
              let pnlTone = 'text-muted';

              if (hasTrade) {
                if (pnl > 0) {
                  cellBg = 'bg-ok-soft';
                  dateTone = 'text-ok';
                  pnlTone = 'text-ok';
                } else if (pnl < 0) {
                  cellBg = 'bg-bad-soft';
                  dateTone = 'text-bad';
                  pnlTone = 'text-bad';
                } else {
                  cellBg = 'bg-paper-2';
                  dateTone = 'text-ink-2';
                  pnlTone = 'text-ink-2';
                }
              } else if (isToday) {
                cellBg = 'bg-cool-soft';
                dateTone = 'text-cool';
              }

              return (
                <Tooltip.Root key={day.toString()}>
                  <Tooltip.Trigger asChild>
                    <div
                      className={cn(
                        'min-h-[66px] sm:min-h-[80px] p-2 flex flex-col justify-between transition-colors select-none cursor-pointer hover:bg-paper',
                        cellBg,
                        !isCurrentMonth && 'opacity-30 pointer-events-none'
                      )}
                    >
                      <div className="flex items-center justify-between">
                        <span className={cn('measured text-xs leading-none', dateTone)}>
                          {format(day, 'd')}
                        </span>
                        {isToday && (
                          <span className="text-[10px] font-medium text-cool">Hoy</span>
                        )}
                      </div>

                      {hasTrade ? (
                        <span
                          className={cn(
                            'measured text-xs text-right truncate max-w-full mt-auto',
                            pnlTone
                          )}
                        >
                          {formatPnlWithDecimals(pnl)}
                        </span>
                      ) : (
                        <span className="h-4" />
                      )}
                    </div>
                  </Tooltip.Trigger>

                  <Tooltip.Portal>
                    <Tooltip.Content
                      className="bg-paper-2 border border-rule-2 p-3 rounded-pill z-[600] min-w-[180px]"
                      sideOffset={6}
                    >
                      <p className="text-muted text-xs border-b border-rule pb-1.5 mb-2 capitalize">
                        {format(day, 'EEEE, d MMMM yyyy', { locale: es })}
                      </p>
                      {hasTrade ? (
                        <div className="space-y-1.5 text-xs">
                          <div className="flex justify-between items-center gap-3">
                            <span className="text-ink-2">PnL neto</span>
                            <span
                              className={`measured ${
                                pnl > 0 ? 'text-ok' : pnl < 0 ? 'text-bad' : 'text-ink-2'
                              }`}
                            >
                              {formatPnlWithDecimals(pnl)}
                            </span>
                          </div>
                          <span
                            className={`chip ${
                              pnl > 0 ? 'chip-ok' : pnl < 0 ? 'chip-bad' : ''
                            }`}
                          >
                            {pnl > 0 ? 'Sesión positiva' : pnl < 0 ? 'Sesión negativa' : 'Breakeven'}
                          </span>
                        </div>
                      ) : (
                        <span className="text-muted text-xs">Sin operaciones registradas</span>
                      )}
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>
              );
            })}
          </div>
        </div>

        {/* LEYENDA */}
        <div className="px-5 py-3 bg-paper-2 border-t border-rule flex flex-wrap items-center justify-between text-xs text-muted gap-2">
          <div className="flex items-center gap-4">
            <span className="chip chip-ok">Sesión positiva</span>
            <span className="chip chip-bad">Sesión negativa</span>
            <span className="chip">Sin actividad</span>
          </div>
          <span>Pasa el cursor sobre cualquier día para ver el cierre</span>
        </div>
      </div>
    </Tooltip.Provider>
  );
}
