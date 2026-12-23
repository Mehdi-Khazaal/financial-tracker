import React, { useState } from 'react';
import { Link, useSearchParams, useNavigate } from 'react-router-dom';
import { resetPassword } from '../utils/api';
import AuthPage, { PasswordField, authLink } from '../components/AuthPage';

const ResetPassword: React.FC = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const token = searchParams.get('token') ?? '';

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError('Passwords do not match');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }
    setError('');
    setLoading(true);
    try {
      await resetPassword(token, password);
      setDone(true);
      setTimeout(() => navigate('/login'), 2500);
    } catch (err: any) {
      setError(err.response?.data?.detail ?? 'Invalid or expired reset link');
    } finally {
      setLoading(false);
    }
  };

  if (!token) {
    return (
      <AuthPage title="This link does not work" intro="It may have been cut short by your mail app.">
        <Link to="/forgot-password" className="btn-gradient pressable w-full min-h-[48px] flex items-center justify-center">Request a new one</Link>
      </AuthPage>
    );
  }

  if (done) {
    return (
      <AuthPage title="Password updated">
        <p role="status" className="text-sm" style={{ color: 'var(--muted)' }}>Taking you to sign in…</p>
      </AuthPage>
    );
  }

  return (
    <AuthPage title="New password" error={error} footer={<Link to="/login" className={authLink}>Back to sign in</Link>}>
      <form onSubmit={handleSubmit} className="space-y-5">
        <PasswordField label="New password" autoComplete="new-password" placeholder="At least 8 characters" value={password} onChange={e => setPassword(e.target.value)} required autoFocus minLength={8} />
        <PasswordField label="Confirm password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)} required />
        <button type="submit" disabled={loading} className="btn-gradient pressable w-full min-h-[48px]">{loading ? 'Saving…' : 'Set New Password'}</button>
      </form>
    </AuthPage>
  );
};

export default ResetPassword;
