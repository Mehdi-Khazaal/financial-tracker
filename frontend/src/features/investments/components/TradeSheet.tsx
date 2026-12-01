import React, { useEffect, useState } from 'react';
import BottomSheet from '../../../components/BottomSheet';
import type { InvestmentPosition } from '../../../types';
import { localDateStr } from '../../../utils/date';
import { shouldAutoFocus } from '../../../utils/device';
import { dollars } from '../../analytics/format';
import { num } from '../calculations';

/**
 * Record a buy or a sale, in dollars of what you put in.
 *
 * A buy moves money from cash into a fund. A sale moves it back, and only up
 * to what you put into that fund: gains are not tracked, so a sale can never
 * add money that was not put in.
 */

interface Props {
  isOpen: boolean;
  onClose: () => void;
  positions: InvestmentPosition[];
  cash: number;
  initialSide?: 'buy' | 'sell';
  onSave: (trade: { symbol: string; amount: number; traded_on: string; side: 'buy' | 'sell' }) => Promise<void>;
}

const TradeSheet: React.FC<Props> = ({ isOpen, onClose, positions, cash, initialSide = 'buy', onSave }) => {
  const [side, setSide] = useState<'buy' | 'sell'>(initialSide);
  const [symbol, setSymbol] = useState('');
  const [amount, setAmount] = useState('');
  const [tradedOn, setTradedOn] = useState(localDateStr());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSide(initialSide);
    setSymbol(initialSide === 'sell' && positions.length === 1 ? positions[0].symbol : '');
    setAmount('');
    setTradedOn(localDateStr());
    setError(null);
  }, [isOpen, initialSide, positions]);

  const ticker = symbol.trim().toUpperCase();
  const held = num(positions.find(p => p.symbol === ticker)?.amount);
  const value = Number(amount);
  const valid = ticker.length > 0 && Number.isFinite(value) && value > 0 && Boolean(tradedOn)
    && (side === 'buy' || value <= held + 0.001);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({ symbol: ticker, amount: Math.round(value * 100) / 100, traded_on: tradedOn, side });
      onClose();
    } catch (err: unknown) {
      const detail = (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Could not save this trade.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title={side === 'buy' ? 'Record a buy' : 'Record a sale'}>
      <form onSubmit={submit} className="px-5 pb-6 space-y-4">
        <div className="inline-flex rounded-md overflow-hidden" style={{ border: '1px solid var(--line-strong)' }} role="group" aria-label="Buy or sale">
          {(['buy', 'sell'] as const).map(option => (
            <button
              key={option}
              type="button"
              onClick={() => setSide(option)}
              aria-pressed={side === option}
              className="px-4 min-h-[40px] text-sm"
              style={side === option
                ? { backgroundColor: 'var(--fg)', color: 'var(--bg)', fontWeight: 600 }
                : { backgroundColor: 'var(--elev-1)', color: 'var(--fg)' }}
            >
              {option === 'buy' ? 'Buy' : 'Sale'}
            </button>
          ))}
        </div>

        <div>
          <label className="form-label" htmlFor="trade-symbol">Fund ticker</label>
          <input
            id="trade-symbol"
            type="text"
            list="trade-symbols"
            value={symbol}
            onChange={event => { setSymbol(event.target.value.toUpperCase()); setError(null); }}
            className="input-dark font-mono uppercase"
            placeholder="SPY"
            autoComplete="off"
            maxLength={12}
            autoFocus={shouldAutoFocus()}
          />
          <datalist id="trade-symbols">
            {positions.map(p => <option key={p.symbol} value={p.symbol} />)}
          </datalist>
        </div>

        <div>
          <label className="form-label" htmlFor="trade-amount">
            {side === 'buy' ? 'Amount spent' : 'How much of what you put in'}
          </label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 font-mono" style={{ color: 'var(--muted)' }}>$</span>
            <input
              id="trade-amount"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={event => { setAmount(event.target.value.replace(/[^0-9.]/g, '')); setError(null); }}
              className="input-dark pl-7 font-mono"
              placeholder="0.00"
            />
          </div>
          <p className="text-xs mt-1.5" style={{ color: 'var(--dim)' }}>
            {side === 'buy'
              ? `The dollar total on the trade confirmation. Cash not invested yet: ${dollars(cash)}.`
              : held > 0
                ? <>You put {dollars(held)} into {ticker}.{' '}
                    <button type="button" className="font-medium" style={{ color: 'var(--accent)' }} onClick={() => setAmount(held.toFixed(2))}>
                      Sold all of it
                    </button>
                  </>
                : 'Pick a fund you hold.'}
          </p>
        </div>

        <div>
          <label className="form-label" htmlFor="trade-date">Date</label>
          <input id="trade-date" type="date" value={tradedOn} onChange={event => setTradedOn(event.target.value)} className="input-dark" />
        </div>

        {error && <p role="alert" className="text-xs" style={{ color: 'var(--neg)' }}>{error}</p>}

        <div className="flex gap-2 pt-1">
          <button type="submit" disabled={!valid || saving} className="btn-gradient flex-1 min-h-[44px] py-2.5 text-sm disabled:opacity-40">
            {saving ? 'Saving…' : side === 'buy' ? 'Save buy' : 'Save sale'}
          </button>
          <button type="button" onClick={onClose} className="btn-ghost min-h-[44px] px-4 py-2.5 text-sm">Cancel</button>
        </div>
      </form>
    </BottomSheet>
  );
};

export default TradeSheet;
