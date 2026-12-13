import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

export interface ResizeHandleProps {
  side: 'left' | 'right'
  currentWidth: number
  onResize: (nextWidth: number) => void
  ariaLabel?: string
}

/**
 * 4px transparent split-pane drag handle with a centered 2px resize indicator.
 * Suppresses native WebContentsView pointer capture via `isResizingSplit` and a
 * full-screen transparent overlay during active drags.
 */
export function ResizeHandle({
  side,
  currentWidth,
  onResize,
  ariaLabel
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startWidth: number
  } | null>(null)

  useEffect(() => {
    return () => {
      if (dragRef.current) {
        dragRef.current = null
        useUiShellStore.getState().setResizingSplit(false)
      }
    }
  }, [])

  const stopDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return
    dragRef.current = null
    setDragging(false)
    useUiShellStore.getState().setResizingSplit(false)
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // Ignore synthetic pointer environments without active capture
    }
  }

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: currentWidth
    }
    setDragging(true)
    useUiShellStore.getState().setResizingSplit(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Ignore environments without setPointerCapture support
    }
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return
    const dx = e.clientX - dragRef.current.startX
    const delta = side === 'left' ? dx : -dx
    onResize(dragRef.current.startWidth + delta)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 32 : 16
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      onResize(currentWidth + (side === 'left' ? -step : step))
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      onResize(currentWidth + (side === 'left' ? step : -step))
    }
  }

  return (
    <>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={ariaLabel ?? (side === 'left' ? '调整左侧栏宽度' : '调整右侧栏宽度')}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={stopDrag}
        onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag}
        onKeyDown={handleKeyDown}
        className="group relative w-1 shrink-0 self-stretch cursor-col-resize app-no-drag select-none touch-none outline-none"
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-1 left-1/2 -translate-x-1/2 w-0.5 rounded-full bg-resize-handle transition-opacity ${
            dragging
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
          }`}
        />
      </div>

      {dragging && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-50 cursor-col-resize select-none"
        />
      )}
    </>
  )
}
