import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { confirmEmailChange, verifyEmail } from '../utils/api';
import AuthPage from '../components/AuthPage';

const VerifyEmail: React.FC = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') ?? '';
  // A new address waits for the button: mail scanners open links too.
  const change = searchParams.get('change') === '1';
  const { user, refresh } = useAuth();

  const [status, setStatus] = useState<'ask' | 'loading' | 'success' | 'error'>(change && token ? 'ask' : 'loading');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) {
      setStatus('error');
      setMessage('No verification token found in the link.');
      return;
    }
    if (change) return;
    verifyEmail(token)
      .then(res => {
        setMessage(typeof res.data?.message === 'string' ? res.data.message : 'Your email is verified');
        setStatus('success');
      })
      .catch(err => {
        setStatus('error');
        setMessage(err.response?.data?.detail ?? 'Invalid or expired verification link.');
      });
  }, [token, change]);

  const confirm = async () => {
    setStatus('loading');
    try {
      setMessage((await confirmEmailChange(token)).data.message);
      setStatus('success');
      if (user) void refresh();
    } catch (err: any) {
      setStatus('error');
      setMessage(err.response?.data?.detail ?? 'The server could not be reached. Open the link again to retry.');
    }
  };

  if (status === 'ask') {
    return (
      <AuthPage title="Use this email?" intro="Fintrack will sign you in and write to you at this address.">
        <button type="button" className="btn-gradient pressable w-full min-h-[48px]" onClick={() => { void confirm(); }}>Use this email</button>
      </AuthPage>
    );
  }

  if (status === 'loading') {
    return <AuthPage title="Checking your link"><p role="status" className="text-sm" style={{ color: 'var(--muted)' }}>One moment…</p></AuthPage>;
  }
  const worked = status === 'success';
  return (
    <AuthPage title={worked ? message : 'That did not work'} intro={worked ? undefined : message}>
      <Link to="/" className="btn-gradient pressable w-full min-h-[48px] flex items-center justify-center">Open Fintrack</Link>
    </AuthPage>
  );
};

export default VerifyEmail;
