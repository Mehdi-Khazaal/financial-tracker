import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { discardAll } from '../../../utils/mutationQueue';
import { deleteMyAccount, exportAccountJson, exportTransactionsCsv } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { useAuth } from '../../../context/AuthContext';
import { useToday } from '../../../hooks/useToday';
import { linkToImport, linkToTaxFolder } from '../../../lib/deepLinks';
import { defaultTaxYear } from '../../../utils/date';

/** Save a blob the API returned as a file, using the server's filename. */
function saveBlob(blob: Blob, fallbackName: string, disposition?: string) {
  const match = /filename="([^"]+)"/.exec(disposition || '');
  const name = match ? match[1] : fallbackName;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

const ExportSection: React.FC = () => {
  const toast = useToast();
  const [busy, setBusy] = useState<'json' | 'csv' | null>(null);
  const taxYear = defaultTaxYear(useToday());

  const run = async (kind: 'json' | 'csv') => {
    setBusy(kind);
    try {
      const res = kind === 'json' ? await exportAccountJson() : await exportTransactionsCsv();
      saveBlob(res.data, kind === 'json' ? 'fintrack-export.json' : 'fintrack-transactions.csv', res.headers?.['content-disposition']);
      toast.success(kind === 'json' ? 'Export ready' : 'CSV ready');
    } catch {
      toast.error('The export could not be prepared. Try again.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card p-5" aria-labelledby="settings-data-heading">
      <h2 className="label mb-1" id="settings-data-heading">Export</h2>
      <p className="text-sm mb-4" style={{ color: 'var(--muted)' }}>
        Everything Fintrack holds about you, in a file you keep. JSON has every record; CSV is your transactions for a spreadsheet.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className="btn-ghost pressable" style={{ minHeight: 44 }} onClick={() => { void run('json'); }} disabled={busy !== null}>
          {busy === 'json' ? 'Preparing…' : 'Export JSON'}
        </button>
        <button type="button" className="btn-ghost pressable" style={{ minHeight: 44 }} onClick={() => { void run('csv'); }} disabled={busy !== null}>
          {busy === 'csv' ? 'Preparing…' : 'Export CSV'}
        </button>
      </div>
      <Link to={linkToTaxFolder(taxYear)} className="section-link inline-flex items-center min-h-[44px] mt-2">Tax folder for {taxYear} →</Link>
    </section>
  );
};

const DeleteSection: React.FC = () => {
  const toast = useToast();
  const navigate = useNavigate();
  const { logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (confirmation.trim().toUpperCase() !== 'DELETE') {
      toast.error('Type DELETE to confirm');
      return;
    }
    setLoading(true);
    try {
      const res = await deleteMyAccount(password, confirmation);
      if (res.data.bank_connections_unremoved > 0) {
        toast.info('Your account is deleted. One bank connection could not be removed at Plaid; it will expire on its own.');
      } else {
        toast.success('Your account and all of its data have been deleted.');
      }
      if (!(await discardAll())) {
        toast.info('Some entries that were waiting to be sent could not be removed from this device. Clear this site\'s data in your browser to remove them.');
      }
      await logout();
      navigate('/', { replace: true });
    } catch (error: any) {
      toast.error(error?.response?.data?.detail || 'The account could not be deleted.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="card p-5" aria-labelledby="settings-delete-heading" style={{ borderColor: 'color-mix(in oklab, var(--neg) 25%, transparent)' }}>
      <h2 className="label mb-1" id="settings-delete-heading" style={{ color: 'var(--neg)' }}>Delete account</h2>
      <p className="text-sm mb-4" style={{ color: 'var(--muted)' }}>
        Removes your bank connections at Plaid, your devices, and every record — immediately and permanently. Export first if you want to keep anything.
      </p>
      {!open ? (
        <button type="button" className="btn-danger pressable w-full" style={{ minHeight: 44 }} onClick={() => setOpen(true)}>
          Delete my account…
        </button>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-3" aria-label="Confirm account deletion">
          <div>
            <label className="label mb-2 block" htmlFor="delete-password">Your password</label>
            <input id="delete-password" type="password" className="input-dark" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required />
          </div>
          <div>
            <label className="label mb-2 block" htmlFor="delete-confirm">Type DELETE to confirm</label>
            <input id="delete-confirm" type="text" className="input-dark font-mono tracking-widest" value={confirmation} onChange={e => setConfirmation(e.target.value)} autoComplete="off" required />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" className="btn-ghost pressable" style={{ minHeight: 44 }} onClick={() => { setOpen(false); setPassword(''); setConfirmation(''); }} disabled={loading}>
              Cancel
            </button>
            <button type="submit" className="btn-danger pressable" style={{ minHeight: 44 }} disabled={loading}>
              {loading ? 'Deleting…' : 'Delete everything'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};

/** Your data: take it out, bring it in, or remove all of it. */
const DataSection: React.FC = () => (
  <div className="space-y-6">
    <ExportSection />
    <section className="card p-5" aria-labelledby="settings-import-heading">
      <h2 className="label mb-1" id="settings-import-heading">Import</h2>
      <p className="text-sm" style={{ color: 'var(--muted)' }}>Add transactions from a bank&apos;s CSV file. You see them before anything is saved.</p>
      <Link to={linkToImport()} className="section-link inline-flex items-center min-h-[44px] mt-2">Import a CSV →</Link>
    </section>
    <DeleteSection />
  </div>
);

export default DataSection;
