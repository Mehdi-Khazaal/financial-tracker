import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { forgotPassword } from '../utils/api';
import AuthPage, { AuthField, authLink } from '../components/AuthPage';

const ForgotPassword: React.FC = () => {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await forgotPassword(email);
      setSent(true);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const back = <Link to="/login" className={authLink}>Back to sign in</Link>;
  if (sent) {
    return (
      <AuthPage title="Check your inbox" footer={back}>
        <p role="status" className="text-sm" style={{ color: 'var(--muted)' }}>
          If <strong className="break-all" style={{ color: 'var(--fg)' }}>{email}</strong> is registered, a reset link is on its way.
        </p>
      </AuthPage>
    );
  }

  return (
    <AuthPage title="Reset password" intro="Enter your email and we will send a reset link." error={error} footer={back}>
      <form onSubmit={handleSubmit} className="space-y-5">
        <AuthField label="Email address" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required autoFocus />
        <button type="submit" disabled={loading} className="btn-gradient pressable w-full min-h-[48px]">{loading ? 'Sending…' : 'Send Reset Link'}</button>
      </form>
    </AuthPage>
  );
};

export default ForgotPassword;
