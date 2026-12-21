'use client';

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`console-skeleton ${className}`} aria-hidden="true" />;
}

export function KpiCardSkeleton() {
  return (
    <div className="p-4 space-y-2.5 bg-paper-2">
      <div className="flex items-center justify-between">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-4 w-12" />
      </div>
      <Skeleton className="h-7 w-32" />
      <Skeleton className="h-2.5 w-28" />
    </div>
  );
}

export function TableRowSkeleton({ cols = 8 }: { cols?: number }) {
  return (
    <tr className="border-b border-rule">
      {Array.from({ length: cols }).map((_, idx) => (
        <td key={idx} className="px-4 py-3">
          <Skeleton className={`h-3.5 ${idx === 0 ? 'w-20' : idx === 1 ? 'w-24' : 'w-14'}`} />
        </td>
      ))}
    </tr>
  );
}
