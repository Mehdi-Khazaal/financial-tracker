import React, { createContext, useContext, useState, useCallback, useId, useRef } from 'react';

// ── Types ─────────────────────────────────────────────────────────────────────
type ToastType = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  type: ToastType;
  message: string;
}

interface ConfirmOptions {
  title?: string;
  danger?: boolean;
  /** The confirm button's text, e.g. "Delete". Defaults to "Confirm". */
  confirmLabel?: string;
}

interface ConfirmState extends ConfirmOptions {
  message: string;
  resolve: (val: boolean) => void;
}

interface ToastContextType {
  success: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  confirm: (message: string, options?: ConfirmOptions) => Promise<boolean>;
}

// ── Context ───────────────────────────────────────────────────────────────────
const ToastContext = createContext<ToastContextType | null>(null);

export const useToast = (): ToastContextType => {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
};

// ── Icon paths ────────────────────────────────────────────────────────────────
const ICONS: Record<ToastType, string> = {
  success: 'M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z',
  error:   'M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z',
  info:    'M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z',
};

const COLORS: Record<ToastType, { bg: string; border: string; icon: string }> = {
  success: { bg: 'color-mix(in oklab, var(--pos) 10%, transparent)',   border: 'color-mix(in oklab, var(--pos) 25%, transparent)',   icon: 'var(--pos)' },
  error:   { bg: 'color-mix(in oklab, var(--neg) 10%, transparent)',   border: 'color-mix(in oklab, var(--neg) 25%, transparent)',   icon: 'var(--neg)' },
  info:    { bg: 'color-mix(in oklab, var(--accent) 10%, transparent)',  border: 'color-mix(in oklab, var(--accent) 25%, transparent)',  icon: 'var(--accent)' },
};

// ── Single toast ───────────────────────────────────────────────────────────────
const ToastBubble: React.FC<{ toast: ToastItem; onDismiss: () => void }> = ({ toast, onDismiss }) => {
  const c = COLORS[toast.type];
  return (
    <div
      className="fade-in flex items-center gap-3 px-4 py-3 rounded-2xl pointer-events-auto min-w-[260px] max-w-[340px]"
      style={{ background: 'var(--elev-1)', border: `1px solid ${c.border}`, boxShadow: `var(--edge-light), var(--shadow-float)` }}>
      <svg viewBox="0 0 20 20" fill={c.icon} className="w-5 h-5 shrink-0">
        <path fillRule="evenodd" d={ICONS[toast.type]} clipRule="evenodd" />
      </svg>
      <p className="text-sm flex-1 font-medium leading-snug" style={{ color: 'var(--fg)' }}>{toast.message}</p>
      <button type="button" aria-label="Dismiss" onClick={onDismiss} className="shrink-0 opacity-40 hover:opacity-80 transition-opacity" style={{ color: 'var(--fg)' }}>
        <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
          <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
        </svg>
      </button>
    </div>
  );
};

// ── Confirm dialog ─────────────────────────────────────────────────────────────
/**
 * Asks before something that cannot be taken back. It is an alert dialog:
 * focus starts on Cancel (the safe answer), Escape cancels, and Tab stays
 * inside, so it also works when opened over a sheet.
 */
const ConfirmDialog: React.FC<{
  state: ConfirmState;
  onAnswer: (val: boolean) => void;
}> = ({ state, onAnswer }) => {
  const titleId = useId();
  const messageId = useId();

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onAnswer(false);
      return;
    }
    if (event.key !== 'Tab') return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    if (buttons.length === 0) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  };

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center px-4" onKeyDown={onKeyDown}>
      <div className="sheet-scrim absolute inset-0 bg-black/40" onClick={() => onAnswer(false)} aria-hidden="true" />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={state.title ? titleId : messageId}
        aria-describedby={state.title ? messageId : undefined}
        className="scale-in relative w-full max-w-sm rounded-lg p-5"
        style={{ backgroundColor: 'var(--elev-1)', border: '1px solid var(--line-strong)', boxShadow: 'var(--edge-light), var(--shadow-modal)' }}>
        {state.title && (
          <p id={titleId} className="font-semibold text-base mb-1.5" style={{ color: 'var(--fg)' }}>{state.title}</p>
        )}
        <p id={messageId} className="text-sm leading-relaxed mb-5" style={{ color: state.title ? 'var(--muted)' : 'var(--fg)' }}>
          {state.message}
        </p>
        <div className="flex gap-2 justify-end">
          <button
            type="button"
            autoFocus
            onClick={() => onAnswer(false)}
            className="btn-ghost pressable min-h-[44px] md:min-h-[38px]">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onAnswer(true)}
            className="pressable min-h-[44px] md:min-h-[38px] px-4 text-sm font-semibold rounded-md"
            style={{ backgroundColor: state.danger ? 'var(--neg)' : 'var(--accent)', color: 'var(--ink-on-fill)' }}>
            {state.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
};

// ── Provider ──────────────────────────────────────────────────────────────────
export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const counter = useRef(0);

  const push = useCallback((type: ToastType, message: string) => {
    const id = ++counter.current;
    setToasts(prev => [...prev, { id, type, message }]);
    setTimeout(() => setToasts(prev => prev.filter(t => t.id !== id)), 3800);
  }, []);

  const success = useCallback((msg: string) => push('success', msg), [push]);
  const error   = useCallback((msg: string) => push('error', msg),   [push]);
  const info    = useCallback((msg: string) => push('info', msg),    [push]);

  const confirm = useCallback((message: string, options?: ConfirmOptions): Promise<boolean> => {
    return new Promise(resolve => {
      setConfirmState({ message, title: options?.title, danger: options?.danger ?? true, confirmLabel: options?.confirmLabel, resolve });
    });
  }, []);

  const dismiss = useCallback((id: number) => setToasts(prev => prev.filter(t => t.id !== id)), []);

  const handleAnswer = (val: boolean) => {
    confirmState?.resolve(val);
    setConfirmState(null);
  };

  return (
    <ToastContext.Provider value={{ success, error, info, confirm }}>
      {children}

      {/* Toast stack — top-right on desktop (beside an open side panel, not over
          its close button), top-center on mobile */}
      <div className="toast-stack fixed top-4 left-1/2 -translate-x-1/2 md:left-auto md:translate-x-0 md:right-5 z-[100] space-y-2 pointer-events-none flex flex-col items-center md:items-end">
        {toasts.map(t => (
          <ToastBubble key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </div>

      {confirmState && <ConfirmDialog state={confirmState} onAnswer={handleAnswer} />}
    </ToastContext.Provider>
  );
};
