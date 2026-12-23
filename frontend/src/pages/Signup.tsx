import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getSignupPolicy } from '../utils/api';
import AuthPage, { AuthField, PasswordField, authLink } from '../components/AuthPage';

const Signup: React.FC = () => {
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  // Read without a session so the page can say up front whether sign-ups are
  // open and whether an invite code is needed, instead of failing on submit.
  const [policy, setPolicy] = useState<{ open: boolean; invite_required: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSignupPolicy()
      .then(res => { if (!cancelled) setPolicy(res.data); })
      .catch(() => { if (!cancelled) setPolicy({ open: true, invite_required: false }); });
    return () => { cancelled = true; };
  }, []);
  const closed = policy !== null && !policy.open;
  const { signup } = useAuth();
  const navigate = useNavigate();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await signup(email, username, password, policy?.invite_required ? inviteCode : undefined);
      navigate('/');
    } catch (err: any) {
      setError(err.response?.data?.detail || 'Signup failed. Try again.');
    } finally {
      setLoading(false);
    }
  };

  if (closed) {
    return (
      <AuthPage title="Sign-ups are closed" intro="Fintrack is not taking new accounts right now.">
        <div role="status">
          <p className="text-sm mb-5" style={{ color: 'var(--muted)' }}>If you already have an account, it works as before.</p>
          <Link to="/login" className="btn-gradient pressable w-full min-h-[48px] flex items-center justify-center">Sign in</Link>
        </div>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Create account"
      error={error}
      footer={<>Already have an account? <Link to="/login" className={authLink}>Sign in</Link></>}
    >
      <form onSubmit={handleSubmit} className="space-y-5">
        <AuthField label="Email" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required autoFocus />
        <AuthField label="Username" type="text" autoComplete="username" autoCapitalize="none" value={username} onChange={e => setUsername(e.target.value)} required />
        <PasswordField label="Password" autoComplete="new-password" placeholder="At least 8 characters" value={password} onChange={e => setPassword(e.target.value)} required minLength={8} />
        {policy?.invite_required && (
          <AuthField id="signup-invite" label="Invite code" type="text" value={inviteCode} onChange={e => setInviteCode(e.target.value)} required autoComplete="off" />
        )}
        <button type="submit" disabled={loading} className="btn-gradient pressable w-full min-h-[48px]">
          {loading ? 'Creating account…' : 'Create Account'}
        </button>
        <p className="text-xs" style={{ color: 'var(--muted)' }}>
          By creating an account you agree to the{' '}
          <Link to="/terms" className="underline">Terms</Link> and <Link to="/privacy" className="underline">Privacy Policy</Link>.
        </p>
      </form>
    </AuthPage>
  );
};

export default Signup;
