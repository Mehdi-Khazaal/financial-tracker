import React, { useState, useEffect, useId, useMemo } from 'react';
import BottomSheet from '../BottomSheet';
import AmountInput from '../AmountInput';
import { createCategory } from '../../utils/api';
import { discard, enqueue, type QueuedMutation } from '../../utils/mutationQueue';
import { SOURCES } from '../../utils/sources';
import { useSources } from '../../hooks/useSources';
import FormNeeds from './FormNeeds';
import CollectionPicker from '../../features/collections/components/CollectionPicker';
import { CategoryChips, DirectionToggle } from '../../features/transactions/components/TransactionFormFields';
import { useDateField } from '../../hooks/useToday';
import { localDateStr } from '../../utils/date';
import { useToast } from '../../context/ToastContext';
import { accountOptionLabel } from './accountOptions';
import { selectableCategories } from './categoryOptions';
import { dollars } from '../../features/analytics/format';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  defaultType?: 'income' | 'expense';
  /** Collections to start ticked, e.g. when adding from a collection's page. */
  defaultCollectionIds?: number[];
  /** An entry the server refused, to correct and send again. */
  entry?: QueuedMutation;
}

const NEEDS = { accounts: SOURCES.accounts };
/** Optional: the form works the same without them. */
const EXTRAS = { categories: SOURCES.categories, collections: SOURCES.collections };
/** How long a save may take before the form says it is still going. */
const SLOW_SAVE_MS = 1200;

const SWATCHES = ['#f59e0b', '#a855f7', '#ff9f43', '#38bdf8', '#fb7185', '#34d399', '#a3e635', '#e879f9'];

/**
 * Record a transaction by hand. Same fields and controls as editing one, with
 * the save button pinned under the form so it is always in reach.
 */
const AddTransactionModal: React.FC<Props> = ({ isOpen, onClose, onSuccess, defaultType = 'expense', defaultCollectionIds, entry }) => {
  const toast = useToast();
  const formId = useId();
  const needs = useSources(NEEDS, isOpen);
  const extras = useSources(EXTRAS, isOpen);
  // A Roth IRA or 401(k) takes deposits and trades on its own page, never
  // income or spending, so it is not offered here.
  const accounts = useMemo(() => needs.data.accounts?.filter(a => a.type !== 'capital'), [needs.data.accounts]);
  const categories = extras.data.categories;
  const collections = useMemo(() => extras.data.collections?.filter(c => !c.is_archived) ?? [], [extras.data.collections]);
  const [type, setType] = useState<'income' | 'expense'>(defaultType);
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [description, setDescription] = useState('');
  const [note, setNote] = useState('');
  const [date, setDate] = useDateField();
  const [loading, setLoading] = useState(false);
  const [showNewCat, setShowNewCat] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newCatColor, setNewCatColor] = useState(SWATCHES[0]);
  const [addingCat, setAddingCat] = useState(false);
  const [collectionIds, setCollectionIds] = useState<number[]>([]);

  useEffect(() => {
    if (!isOpen) return;
    if (!entry) {
      setType(defaultType);
      setCollectionIds(defaultCollectionIds ?? []);
      return;
    }
    const { amount: signed, account_id, category_id, description: name, note: savedNote, transaction_date, collection_ids } = entry.payload;
    setType(Number(signed) > 0 ? 'income' : 'expense');
    setAmount(String(Math.abs(Number(signed))));
    setAccountId(String(account_id));
    setCategoryId(category_id ? String(category_id) : '');
    setDescription(name ?? '');
    setNote(savedNote ?? '');
    setDate(transaction_date);
    setCollectionIds(collection_ids ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, defaultType, entry]);

  useEffect(() => {
    // Keep the account used last time, if it still exists.
    if (!accounts || accounts.length === 0) return;
    setAccountId(current => (accounts.some(a => String(a.id) === current) ? current : String(accounts[0].id)));
  }, [accounts]);

  useEffect(() => {
    // Start on "Uncategorized", and drop a pick that does not exist for the
    // new type. Preselecting the first category alphabetically filed every
    // expense the user forgot to categorize under "Education"; an
    // uncategorized one lands in the Review inbox instead, where it gets noticed.
    if (!categories) return;
    const filtered = selectableCategories(categories, type);
    setCategoryId(current => (filtered.some(c => String(c.id) === current) ? current : ''));
  }, [type, categories]);

  const handleAddCat = async () => {
    if (!newCatName.trim()) return;
    setAddingCat(true);
    try {
      const res = await createCategory({ name: newCatName.trim(), type, color: newCatColor });
      extras.update('categories', list => [...list, res.data]);
      setCategoryId(String(res.data.id));
      setNewCatName(''); setShowNewCat(false);
    } catch {
      toast.error('Could not add that category');
    } finally { setAddingCat(false); }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amount || parseFloat(amount) <= 0) return;
    setLoading(true);
    const size = Math.round(Math.abs(parseFloat(amount)) * 100) / 100;
    const finalAmount = type === 'expense' ? -size : size;
    const payload = {
      account_id: parseInt(accountId),
      category_id: categoryId ? parseInt(categoryId) : null,
      amount: finalAmount,
      description: description.trim() || null,
      transaction_date: date,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(collectionIds.length > 0 ? { collection_ids: collectionIds } : {}),
    };

    // What the entry looks like until the server has it. The negative id never
    // collides with a real one.
    const snapshot = {
      id: -Date.now(),
      user_id: 0,
      ...payload,
      created_at: new Date().toISOString(),
      _pending: true as const,
    };

    // "Saved" is only said once the server has it. Until then: "Saving", or
    // "Waiting to send" when there is no connection.
    let settled = false;
    try {
      await enqueue({
        kind: 'transaction.create',
        method: 'POST',
        path: '/transactions',
        payload,
        snapshot,
        onSuccess: () => {
          settled = true;
          toast.success('Saved');
          onSuccess();
        },
        onError: message => {
          settled = true;
          toast.error(`Not saved: ${message} It is kept on your transactions page to correct.`);
        },
      });
    } catch {
      toast.error('This entry could not be kept on this device, so it was not saved. Try again.');
      setLoading(false);
      return;
    }
    if (entry) await discard(entry.id).catch(() => {});
    if (navigator.onLine === false) toast.info('Waiting to send. It goes out when you are back online.');
    else window.setTimeout(() => { if (!settled) toast.info('Saving. The server is slow, and your entry is safe on this device.'); }, SLOW_SAVE_MS);
    setLoading(false);
    onClose();
    setAmount(''); setDescription(''); setNote(''); setDate(localDateStr());
  };

  const filteredCats = selectableCategories(categories ?? [], type);
  const noun = type === 'expense' ? 'expense' : 'income';
  const valid = !!amount && parseFloat(amount) > 0 && !!accountId && !!date;

  const footer = accounts && accounts.length > 0 ? (
    <button type="submit" form={formId} disabled={loading || !valid} className="btn-gradient pressable flex-1">
      {loading ? 'Saving…' : `${entry ? 'Send' : 'Save'} ${noun}${valid ? ` · ${dollars(parseFloat(amount))}` : ''}`}
    </button>
  ) : undefined;

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title={entry ? 'Correct entry' : type === 'expense' ? 'Add expense' : 'Add income'} footer={footer}>
      <div className="px-5 pb-6">
        {!accounts ? <FormNeeds live={needs} /> : accounts.length === 0 ? (
          <p className="text-sm text-center py-8" style={{ color: 'var(--muted)' }}>Add an account first before recording transactions.</p>
        ) : (
          <form id={formId} onSubmit={handleSubmit} className="space-y-5">
            {entry?.lastError && (
              <p className="text-sm" style={{ color: 'var(--neg)' }} role="note">Not saved: {entry.lastError}</p>
            )}
            <DirectionToggle value={type} onChange={setType} />

            <AmountInput id="transaction-amount" value={amount} onChange={setAmount} />

            <div>
              <label className="form-label" htmlFor="transaction-note">Description</label>
              <input id="transaction-note" type="text" value={description} onChange={e => setDescription(e.target.value)}
                className="input-dark" placeholder="What was this for?" autoComplete="off" />
            </div>

            {extras.missing.includes('categories') ? (
              <p className="text-sm" style={{ color: 'var(--muted)' }}>Categories could not be loaded. You can still save this and pick one later in Review.</p>
            ) : showNewCat ? (
              <div>
                <div className="flex items-center justify-between gap-3 mb-1.5">
                  <span className="form-label mb-0">New category</span>
                  <button type="button" onClick={() => setShowNewCat(false)}
                    className="min-h-[36px] px-2 text-sm font-medium" style={{ color: 'var(--accent)' }}>
                    Cancel
                  </button>
                </div>
                <div className="p-3 rounded-md space-y-3" style={{ border: '1px solid var(--line)' }}>
                  <label className="sr-only" htmlFor="new-category-name">Category name</label>
                  <input id="new-category-name" value={newCatName} onChange={e => setNewCatName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void handleAddCat(); } }}
                    placeholder="Name, e.g. Dining" className="input-dark text-sm" autoFocus />
                  <div className="flex flex-wrap gap-2" role="group" aria-label="Colour">
                    {SWATCHES.map(c => (
                      <button key={c} type="button" onClick={() => setNewCatColor(c)}
                        className="color-swatch"
                        style={{ backgroundColor: c }}
                        aria-label={`Use ${c} for this category`}
                        aria-pressed={newCatColor === c} />
                    ))}
                  </div>
                  <button type="button" onClick={handleAddCat} disabled={addingCat || !newCatName.trim()}
                    className="btn-gradient pressable w-full">
                    {addingCat ? 'Adding…' : 'Add category'}
                  </button>
                </div>
              </div>
            ) : (
              <CategoryChips
                categories={filteredCats}
                value={categoryId}
                onChange={setCategoryId}
                action={(
                  <button type="button" onClick={() => setShowNewCat(true)}
                    className="min-h-[36px] px-2 text-sm font-medium" style={{ color: 'var(--accent)' }}>
                    + New
                  </button>
                )}
              />
            )}

            <div>
              <label className="form-label" htmlFor="transaction-account">Account</label>
              <select id="transaction-account" value={accountId} onChange={e => setAccountId(e.target.value)} className="input-dark">
                {accounts.map(a => (
                  <option key={a.id} value={a.id}>{accountOptionLabel(a)}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="form-label" htmlFor="transaction-date">Date</label>
              <input id="transaction-date" type="date" value={date} onChange={e => setDate(e.target.value)} className="input-dark" required />
            </div>

            <div>
              <label className="form-label" htmlFor="transaction-own-note">Note (optional)</label>
              <textarea id="transaction-own-note" rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)}
                className="input-dark resize-none" placeholder="Anything worth remembering" />
            </div>

            {collections.length > 0 && (
              <CollectionPicker
                collections={collections}
                selected={collectionIds}
                onToggle={id => setCollectionIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))}
                label="Collections (optional)"
              />
            )}
          </form>
        )}
      </div>
    </BottomSheet>
  );
};

export default AddTransactionModal;
