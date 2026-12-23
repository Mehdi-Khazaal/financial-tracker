import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { linkToSettingsSection } from '../lib/deepLinks';
import { getSignupPolicy } from '../utils/api';
import AuthPage, { AuthField, PasswordField, authLink } from '../components/AuthPage';

const Login: React.FC = () => {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Set when the password was right and the account also wants a code.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const { login, completeTwoFactor } = useAuth();
  const navigate = useNavigate();
  // Offered once the server says the door is open, as on the front page.
  const [signupsOpen, setSignupsOpen] = useState(false);
  useEffect(() => {
    let left = false;
    getSignupPolicy()
      .then(res => { if (!left) setSignupsOpen(res.data.open); })
      .catch(() => { if (!left) setSignupsOpen(true); });
    return () => { left = true; };
  }, []);

  const handleCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    setError('');
    setLoading(true);
    try {
      const { recoveryCodesRemaining } = await completeTwoFactor(challenge, code.trim());
      // Signed in with a recovery code and running out: go straight to where new ones are made.
      navigate(recoveryCodesRemaining !== null && recoveryCodesRemaining <= 3 ? linkToSettingsSection('security') : '/');
    } catch (requestError: any) {
      const status = requestError?.response?.status;
      const detail = requestError?.response?.data?.detail;
      if (status === 429) setError('Too many attempts. Please wait a minute and try again.');
      else if (typeof detail === 'string' && detail.includes('expired')) { setChallenge(null); setCode(''); setError(detail); }
      else if (status === 401) setError(useRecovery ? "That recovery code didn't work" : "That code didn't work");
      else setError('Sign-in service is temporarily unavailable. Please try again shortly.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await login(identifier, password);
      if (result.twoFactorChallenge) {
        setChallenge(result.twoFactorChallenge);
        setCode('');
        setUseRecovery(false);
        return;
      }
      navigate('/');
    } catch (requestError: any) {
      const status = requestError?.response?.status;
      if (status === 401) {
        setError('Invalid email or password');
      } else if (status === 429) {
        setError('Too many sign-in attempts. Please wait a minute and try again.');
      } else {
        setError('Sign-in service is temporarily unavailable. Please try again shortly.');
      }
    } finally {
      setLoading(false);
    }
  };

  const restart = () => { setChallenge(null); setCode(''); setError(''); setPassword(''); };

  if (challenge) {
    return (
      <AuthPage
        title="Two-step verification"
        intro={useRecovery ? 'Enter one of the recovery codes you saved.' : 'Enter the code from your authenticator app.'}
        error={error}
      >
        <form onSubmit={handleCode} className="space-y-5" aria-label="Two-step verification">
          <AuthField
            id="login-code"
            key={useRecovery ? 'recovery' : 'app'}
            label={useRecovery ? 'Recovery code' : 'Code from your authenticator app'}
            type="text"
            value={code}
            onChange={e => setCode(e.target.value)}
            placeholder={useRecovery ? 'xxxxx-xxxxx' : '123 456'}
            inputMode={useRecovery ? 'text' : 'numeric'}
            autoComplete="one-time-code"
            className="font-mono"
            required
            autoFocus
          />
          <button type="submit" disabled={loading || code.trim().length < 6} className="btn-gradient pressable w-full min-h-[48px]">
            {loading ? 'Checking…' : 'Verify'}
          </button>
          <div className="flex justify-between gap-3">
            <button type="button" className={authLink} onClick={() => { setUseRecovery(v => !v); setCode(''); setError(''); }}>
              {useRecovery ? 'Use the app instead' : 'Use a recovery code'}
            </button>
            <button type="button" className={authLink} onClick={restart}>Start over</button>
          </div>
        </form>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Sign in"
      error={error}
      footer={signupsOpen && <>New here? <Link to="/signup" className={authLink}>Create an account</Link></>}
    >
      <form onSubmit={handleSubmit} className="space-y-5">
        <AuthField
          id="login-identifier"
          label="Email or Username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          value={identifier}
          onChange={e => setIdentifier(e.target.value)}
          required
          autoFocus
        />
        <PasswordField
          id="login-password"
          label="Password"
          autoComplete="current-password"
          value={password}
          onChange={e => setPassword(e.target.value)}
          required
        />
        <button type="submit" disabled={loading} className="btn-gradient pressable w-full min-h-[48px]">
          {loading ? 'Signing in…' : 'Sign In'}
        </button>
        <Link to="/forgot-password" className={authLink}>Forgot password?</Link>
      </form>
    </AuthPage>
  );
};

export default Login;
