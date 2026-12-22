import React, { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';

type RequireAuthProps = {
  children: React.ReactNode;
};

/**
 * Shown when the server gives no usable answer and nothing is saved on this
 * device to show instead. It is not a sign-in page: not being able to ask
 * is not the same as being signed out.
 */
export const ConnectionScreen: React.FC = () => {
  const { retryConnection } = useAuth();
  return (
    <main className="flex items-center justify-center px-6" style={{ backgroundColor: 'var(--bg)', minHeight: '100dvh' }}>
      <div className="w-full" style={{ maxWidth: 360 }}>
        <h1 className="text-lg font-semibold" style={{ color: 'var(--fg)' }}>Can&rsquo;t reach the server</h1>
        <p className="text-sm mt-2 mb-5 leading-relaxed" style={{ color: 'var(--muted)' }} role="status">
          You are still signed in. The server may be waking up, which takes about a minute. Fintrack keeps trying.
        </p>
        <button type="button" className="btn-gradient pressable w-full" onClick={retryConnection}>Try now</button>
      </div>
    </main>
  );
};

export const FullScreenLoader: React.FC = () => {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 5000);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div
      className="flex flex-col gap-4 items-center justify-center"
      role="status"
      style={{ backgroundColor: 'var(--bg)', minHeight: '100dvh' }}
    >
      <div
        className="w-7 h-7 rounded-full border-2 border-t-transparent spin-slow"
        style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
        aria-hidden="true"
      />
      {slow
        ? <p className="text-sm" style={{ color: 'var(--muted)' }}>Waking the server. This can take a minute.</p>
        : <span className="sr-only">Loading</span>}
    </div>
  );
};

export const RequireAuth: React.FC<RequireAuthProps> = ({ children }) => {
  const { user, loading, connection } = useAuth();
  const userId = user?.id;

  // Keeps this device's notifications working; see `refreshPushSubscription`.
  useEffect(() => {
    if (userId == null || !('Notification' in window) || Notification.permission !== 'granted') return;
    import('../../utils/push').then(push => push.refreshPushSubscription(userId)).catch(() => {});
  }, [userId]);

  if (loading) {
    return <FullScreenLoader />;
  }

  if (!user && connection === 'unreachable') return <ConnectionScreen />;
  if (!user) {
    return <Navigate to="/login" replace />;
  }

  // Another person's page starts from nothing, never from this one's state.
  return <React.Fragment key={user.id}>{children}</React.Fragment>;
};
