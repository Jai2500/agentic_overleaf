import React, { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface ResizeHandleProps {
  ariaLabel: string;
  onDragDelta: (deltaPx: number) => void;
  onReset: () => void;
  onCollapseLeft?: () => void;
  onCollapseRight?: () => void;
  collapseLeftTitle?: string;
  collapseRightTitle?: string;
}

/**
 * Accessible vertical drag handle with Pointer Capture so resizing remains
 * buttery-smooth when crossing over PDF.js canvases or CodeMirror editors.
 * Double-click resets the pane to its default size.
 */
export const ResizeHandle: React.FC<ResizeHandleProps> = ({
  ariaLabel,
  onDragDelta,
  onReset,
  onCollapseLeft,
  onCollapseRight,
  collapseLeftTitle,
  collapseRightTitle,
}) => {
  const [dragging, setDragging] = useState(false);
  const lastXRef = useRef<number | null>(null);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Ignore clicks on quick-collapse chevron buttons
    if ((e.target as HTMLElement).closest('button')) return;
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    lastXRef.current = e.clientX;
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lastXRef.current === null) return;
    const dx = e.clientX - lastXRef.current;
    if (dx !== 0) {
      lastXRef.current = e.clientX;
      onDragDelta(dx);
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (lastXRef.current === null) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    lastXRef.current = null;
    setDragging(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onDragDelta(-step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onDragDelta(step);
    } else if (e.key === 'Home' || e.key === 'Enter') {
      e.preventDefault();
      onReset();
    }
  };

  const hasQuickButtons = Boolean(onCollapseLeft || onCollapseRight);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      tabIndex={0}
      title={`${ariaLabel} (drag to resize, double-click to reset)`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      className={`group relative w-1.5 shrink-0 cursor-col-resize select-none flex items-center justify-center transition-colors focus:outline-none z-10 ${
        dragging
          ? 'bg-indigo-500/30'
          : 'bg-transparent hover:bg-indigo-500/15 focus-visible:bg-indigo-500/20'
      }`}
    >
      {/* Crisp 1px center divider line */}
      <span
        className={`w-px h-full transition-colors ${
          dragging
            ? 'bg-indigo-600'
            : 'bg-gray-200 group-hover:bg-indigo-400'
        }`}
      />

      {/* Overleaf-style quick collapse chevrons on the central Editor/PDF divider */}
      {hasQuickButtons && (
        <div className="absolute top-1/2 -translate-y-1/2 flex flex-col gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
          {onCollapseLeft && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCollapseLeft();
              }}
              title={collapseLeftTitle ?? 'PDF only'}
              aria-label={collapseLeftTitle ?? 'PDF only'}
              className="w-4 h-5 rounded border border-gray-300 bg-white shadow-xs flex items-center justify-center text-gray-600 hover:text-indigo-700 hover:border-indigo-400 cursor-pointer"
            >
              <ChevronLeft className="w-3 h-3" />
            </button>
          )}
          {onCollapseRight && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onCollapseRight();
              }}
              title={collapseRightTitle ?? 'Editor only'}
              aria-label={collapseRightTitle ?? 'Editor only'}
              className="w-4 h-5 rounded border border-gray-300 bg-white shadow-xs flex items-center justify-center text-gray-600 hover:text-indigo-700 hover:border-indigo-400 cursor-pointer"
            >
              <ChevronRight className="w-3 h-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
};
