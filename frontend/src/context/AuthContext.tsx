import React, { createContext, useState, useContext, useEffect, useCallback, useRef } from 'react';
import {
  login as apiLogin, signup as apiSignup, logout as apiLogout, getMe, loginTwoFactor as apiLoginTwoFactor,
  clearReadCache, SESSION_ENDED_EVENT,
} from '../utils/api';
import { keepAppBadge, setAppBadge } from '../utils/appBadge';
import { OWNER_KEY, eraseDeviceCopy, keepDeviceCopy, openDeviceCopy } from '../utils/deviceCopy';
import { retryFailedReads } from '../utils/readCache';
import { setQueueUser } from '../utils/mutationQueue';
import { User } from '../types';

/**
 * `checking`: waiting for the server's first answer. `unreachable`: it did not
 * answer, and is being asked again. `ready`: it answered, either way.
 */
export type Connection = 'checking' | 'unreachable' | 'ready';

interface AuthContextType {
  user: User | null;
  /** Nothing is known yet about who this is. */
  loading: boolean;
  connection: Connection;
  /** Ask the server again now instead of at the next automatic try. */
  retryConnection: () => void;
  /** Resolves to a challenge when the account also needs a code; otherwise the user is signed in. */
  login: (identifier: string, password: string) => Promise<{ twoFactorChallenge?: string }>;
  completeTwoFactor: (challenge: string, code: string) => Promise<{ recoveryCodesRemaining: number | null }>;
  signup: (email: string, username: string, password: string, inviteCode?: string) => Promise<void>;
  /** Re-read the session after something server-side changed (e.g. verification). */
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

/** Seconds between tries while the server cannot be reached. A cold start takes up to a minute. */
/** Set while a sign-out still has to reach the server. */
const SIGN_OUT_KEY = 'ft_sign_out';
const RETRY_SECONDS = [2, 4, 8, 15, 30];

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  // The user as the server confirmed it. Until then `user` may come from the
  // copy on this device, which is enough to look at but not to send as.
  const [confirmed, setConfirmed] = useState<User | null>(null);
  const [connection, setConnection] = useState<Connection>('checking');
  const attempt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  /** Bumped whenever an answer still on its way must be ignored. */
  const generation = useRef(0);
  /** The check itself, for the timer it sets to call it again. */
  const again = useRef<() => void>(() => {});
  const userRef = useRef<User | null>(null);
  userRef.current = user;

  /** The server says who this is. Drops anything held for someone else. */
  const accept = useCallback((next: User) => {
    generation.current += 1;
    window.clearTimeout(timer.current);
    attempt.current = 0;
    const owner = localStorage.getItem(OWNER_KEY);
    if ((userRef.current && userRef.current.id !== next.id) || (owner && owner !== String(next.id))) {
      clearReadCache();
      setAppBadge(0);
      void eraseDeviceCopy();
    }
    localStorage.removeItem(SIGN_OUT_KEY);
    setUser(next);
    setConfirmed(next);
    setConnection('ready');
  }, []);

  const end = useCallback(() => {
    generation.current += 1;
    window.clearTimeout(timer.current);
    setQueueUser(null);
    clearReadCache();
    setAppBadge(0);
    setUser(null);
    setConfirmed(null);
    setConnection('ready');
    return eraseDeviceCopy();
  }, []);

  const check = useCallback(async () => {
    const mine = ++generation.current;
    window.clearTimeout(timer.current);
    try {
      if (localStorage.getItem(SIGN_OUT_KEY)) {
        // Signed out here while the server could not be told. Tell it first.
        await apiLogout().catch(err => { if (err?.response?.status !== 401) throw err; });
        if (generation.current !== mine) return;
        localStorage.removeItem(SIGN_OUT_KEY);
        void end();
        return;
      }
      const res = await getMe();
      if (generation.current !== mine) return;
      accept(res.data);
      retryFailedReads();
    } catch (err: any) {
      if (generation.current !== mine) return;
      // Only a 401 means signed out. A server that is waking up, an error page
      // or no network says nothing about the session, so keep asking.
      if (err?.response?.status === 401) { localStorage.removeItem(SIGN_OUT_KEY); void end(); return; }
      setConnection('unreachable');
      const seconds = RETRY_SECONDS[Math.min(attempt.current, RETRY_SECONDS.length - 1)];
      attempt.current += 1;
      timer.current = window.setTimeout(() => again.current(), seconds * 1000);
    }
  }, [accept, end]);

  useEffect(() => { again.current = () => { void check(); }; }, [check]);

  const retryConnection = useCallback(() => {
    attempt.current = 0;
    setConnection('checking');
    void check();
  }, [check]);

  useEffect(() => {
    // Show the last Overview at once; the session is checked at the same time,
    // and a rejected one takes it down again (`end`).
    let live = true;
    if (!localStorage.getItem(SIGN_OUT_KEY)) void openDeviceCopy().then(saved => {
      if (live && saved && !userRef.current && localStorage.getItem(OWNER_KEY) === String(saved.id)) setUser(saved);
    }).catch(() => {});
    void check();
    const onEnded = () => { void end(); };
    // Another tab signed in, out, or as someone else.
    const onStorage = (event: StorageEvent) => {
      if (event.key === OWNER_KEY && event.newValue !== event.oldValue && event.newValue !== String(userRef.current?.id ?? '')) void check();
    };
    const onOnline = () => { if (timer.current !== undefined && attempt.current > 0) { attempt.current = 0; void check(); } };
    window.addEventListener(SESSION_ENDED_EVENT, onEnded);
    window.addEventListener('storage', onStorage);
    window.addEventListener('online', onOnline);
    return () => {
      live = false;
      window.clearTimeout(timer.current);
      window.removeEventListener(SESSION_ENDED_EVENT, onEnded);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('online', onOnline);
    };
  }, [check, end]);

  useEffect(() => {
    if (!confirmed) return undefined;
    setQueueUser(confirmed.id, true);
    const stopCopy = keepDeviceCopy(confirmed);
    const stopBadge = keepAppBadge();
    return () => { stopCopy(); stopBadge(); };
  }, [confirmed]);

  // Entries waiting to be sent are shown before the session is confirmed, but
  // only sent after: the cookie might belong to someone else by now.
  useEffect(() => { if (user && !confirmed) setQueueUser(user.id, false); }, [user, confirmed]);

  const login = async (identifier: string, password: string) => {
    const res = await apiLogin(identifier, password);
    if (res.data?.two_factor_required) return { twoFactorChallenge: String(res.data.challenge) };
    const me = await getMe();
    accept(me.data);
    return {};
  };

  const completeTwoFactor = async (challenge: string, code: string) => {
    const res = await apiLoginTwoFactor(challenge, code);
    const me = await getMe();
    accept(me.data);
    const remaining = res.data?.recovery_codes_remaining;
    return { recoveryCodesRemaining: typeof remaining === 'number' ? remaining : null };
  };

  const signup = async (email: string, username: string, password: string, inviteCode?: string) => {
    await apiSignup(email, username, password, inviteCode);
    const me = await getMe();
    accept(me.data);
  };

  const refresh = async () => {
    try {
      const me = await getMe();
      accept(me.data);
    } catch {
      /* keep the current session; a transient failure is not a sign-out */
    }
  };

  const logout = async () => {
    // Off this device first: the request can take a minute on a waking server.
    clearReadCache();
    await eraseDeviceCopy();
    let told = true;
    await apiLogout().catch(err => { told = err?.response?.status === 401; });
    // The cookies are still good, and only the server can remove them. Without
    // this a reload would sign the person back in.
    if (!told) localStorage.setItem(SIGN_OUT_KEY, '1');
    await end();
    if (!told) void check();
  };

  return (
    <AuthContext.Provider value={{
      user, loading: !user && connection === 'checking', connection, retryConnection,
      login, completeTwoFactor, signup, logout, refresh,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
