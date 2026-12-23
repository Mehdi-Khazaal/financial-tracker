import React, { useState } from 'react';
import { Avatar } from '../components/SettingsPrimitives';
import { changeEmail, changeUsername } from '../../../utils/api';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';

/** Account: who you are signed in as, changing that, and signing out. */

interface Props {
  username: string;
  email: string;
  onSignOut: () => void;
}

const detailOf = (error: any, fallback: string): string => {
  const detail = error?.response?.data?.detail;
  return typeof detail === 'string' ? detail : Array.isArray(detail) && detail[0]?.msg ? String(detail[0].msg).replace(/^Value error,\s*/, '') : fallback;
};

/** One value with a Change button that opens its form in place. */
const EditableValue: React.FC<{
  label: string;
  value: string;
  children: (close: () => void) => React.ReactNode;
}> = ({ label, value, children }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="py-3" style={{ borderTop: '1px solid var(--line)' }}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs" style={{ color: 'var(--muted)' }}>{label}</p>
          <p className="text-sm font-medium break-all" style={{ color: 'var(--fg)' }}>{value}</p>
        </div>
        {!open && (
          <button type="button" className="section-link min-h-[44px] px-2 shrink-0" onClick={() => setOpen(true)} aria-label={`Change ${label.toLowerCase()}`}>
            Change
          </button>
        )}
      </div>
      {open && children(() => setOpen(false))}
    </div>
  );
};

const FormButtons: React.FC<{ busy: boolean; submit: string; onCancel: () => void }> = ({ busy, submit, onCancel }) => (
  <div className="flex gap-2">
    <button type="submit" className="btn-gradient" style={{ minHeight: 44 }} disabled={busy}>{busy ? 'Saving…' : submit}</button>
    <button type="button" className="btn-ghost" style={{ minHeight: 44 }} onClick={onCancel} disabled={busy}>Cancel</button>
  </div>
);

const UsernameForm: React.FC<{ current: string; onClose: () => void }> = ({ current, onClose }) => {
  const toast = useToast();
  const { refresh } = useAuth();
  const [value, setValue] = useState(current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (value.trim() === current) { onClose(); return; }
    setBusy(true);
    try {
      await changeUsername(value.trim());
      await refresh();
      toast.success('Username changed');
      onClose();
    } catch (err) {
      setError(detailOf(err, 'The username could not be changed'));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3 mt-3" aria-label="Change username">
      <div>
        <label className="form-label" htmlFor="new-username">New username</label>
        <input id="new-username" className="input-dark" value={value} onChange={e => { setValue(e.target.value); setError(null); }}
          autoComplete="username" autoCapitalize="none" required maxLength={50} aria-invalid={!!error} aria-describedby={error ? 'new-username-error' : undefined} />
        {error && <p id="new-username-error" role="alert" className="text-xs mt-1.5" style={{ color: 'var(--neg)' }}>{error}</p>}
      </div>
      <FormButtons busy={busy} submit="Save" onCancel={onClose} />
    </form>
  );
};

const EmailForm: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await changeEmail(email.trim(), password);
      setSentTo(email.trim());
    } catch (err) {
      setError(detailOf(err, 'The email could not be changed'));
    } finally {
      setBusy(false);
    }
  };

  if (sentTo) {
    return (
      <div className="mt-3" role="status">
        <p className="text-sm" style={{ color: 'var(--fg)' }}>
          We sent a link to <strong className="break-all">{sentTo}</strong>. Open it and confirm there to change your email.
        </p>
        <button type="button" className="btn-ghost mt-3" style={{ minHeight: 44 }} onClick={onClose}>Done</button>
      </div>
    );
  }
  return (
    <form onSubmit={submit} className="space-y-3 mt-3" aria-label="Change email">
      <div>
        <label className="form-label" htmlFor="new-email">New email</label>
        <input id="new-email" type="email" className="input-dark" value={email} onChange={e => setEmail(e.target.value)} autoComplete="email" required />
      </div>
      <div>
        <label className="form-label" htmlFor="email-password">Your password</label>
        <input id="email-password" type="password" className="input-dark" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required />
      </div>
      {error && <p role="alert" className="text-xs" style={{ color: 'var(--neg)' }}>{error}</p>}
      <FormButtons busy={busy} submit="Send the link" onCancel={onClose} />
    </form>
  );
};

const AccountSection: React.FC<Props> = ({ username, email, onSignOut }) => (
  <section className="card p-5" aria-labelledby="settings-profile-heading">
    <h2 className="sr-only" id="settings-profile-heading">Profile</h2>
    <div className="mb-4"><Avatar label={username} size="lg" /></div>
    <EditableValue label="Username" value={username}>
      {close => <UsernameForm current={username} onClose={close} />}
    </EditableValue>
    <EditableValue label="Email" value={email}>
      {close => <EmailForm onClose={close} />}
    </EditableValue>
    <div className="pt-4" style={{ borderTop: '1px solid var(--line)' }}>
      <button type="button" onClick={onSignOut} className="btn-ghost w-full" style={{ minHeight: 44 }}>Sign out</button>
      <p className="text-xs mt-2" style={{ color: 'var(--muted)' }}>
        Signs out this device only. Your other devices are under Security.
      </p>
    </div>
  </section>
);

export default AccountSection;
