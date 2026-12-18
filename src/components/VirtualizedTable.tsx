import React, { useEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { usePerformanceMonitor } from '../hooks/usePerformanceMonitor';

export interface VirtualizedTableProps<T> {
  items: T[];
  getRowKey: (item: T, index: number) => string;
  estimateSize?: number;
  overscan?: number;
  colSpan: number;
  header: React.ReactNode;
  renderRow: (item: T, index: number) => React.ReactNode;
  emptyState: React.ReactNode;
  maxHeightClassName?: string;
  minWidthClassName?: string;
  resetScrollKey?: string | number;
  dataTestId?: string;
}

export function VirtualizedTable<T>({
  items,
  getRowKey,
  estimateSize = 58,
  overscan = 8,
  colSpan,
  header,
  renderRow,
  emptyState,
  maxHeightClassName = 'max-h-[600px]',
  minWidthClassName = 'w-full',
  resetScrollKey,
  dataTestId,
}: VirtualizedTableProps<T>) {
  const scrollParentRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => estimateSize,
    overscan,
    initialRect: { width: 1200, height: 600 },
  });

  useEffect(() => {
    if (resetScrollKey === undefined) return;
    if (scrollParentRef.current) {
      scrollParentRef.current.scrollTop = 0;
    }
    virtualizer.scrollToOffset(0);
  }, [resetScrollKey, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  usePerformanceMonitor(dataTestId || 'VirtualizedTable', {
    totalItems: items.length,
    renderedItems: virtualItems.length,
  });

  const paddingTop = virtualItems.length > 0 ? virtualItems[0].start : 0;
  const paddingBottom =
    virtualItems.length > 0 ? Math.max(0, totalSize - virtualItems[virtualItems.length - 1].end) : 0;

  return (
    <div
      ref={scrollParentRef}
      data-testid={dataTestId}
      className={`w-full max-w-full overflow-auto ${maxHeightClassName}`}
    >
      <table className={`${minWidthClassName} text-left border-collapse`}>
        <thead className="sticky top-0 z-10 bg-[#F4F7FA] dark:bg-[#0F1623] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B]">
          {header}
        </thead>
        <tbody
          className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] text-sm"
          data-virtual-total={items.length}
          data-virtual-rendered={virtualItems.length}
        >
          {items.length === 0 ? (
            <tr>
              <td colSpan={colSpan} className="py-12 text-center">
                {emptyState}
              </td>
            </tr>
          ) : (
            <>
              {paddingTop > 0 && (
                <tr aria-hidden="true">
                  <td
                    colSpan={colSpan}
                    style={{ height: `${paddingTop}px`, padding: 0, border: 0 }}
                  />
                </tr>
              )}
              {virtualItems.map((virtualRow) => {
                const item = items[virtualRow.index];
                if (!item) return null;
                return (
                  <React.Fragment key={getRowKey(item, virtualRow.index)}>
                    {renderRow(item, virtualRow.index)}
                  </React.Fragment>
                );
              })}
              {paddingBottom > 0 && (
                <tr aria-hidden="true">
                  <td
                    colSpan={colSpan}
                    style={{ height: `${paddingBottom}px`, padding: 0, border: 0 }}
                  />
                </tr>
              )}
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}
