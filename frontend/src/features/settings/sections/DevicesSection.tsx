import React, { useCallback, useEffect, useState } from 'react';
import { getDevices, logoutEverywhere, signOutDevice, type SignedInDevice } from '../../../utils/api';
import { utcTime } from '../../../utils/date';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';
import { LoadingBlock, SectionErrorBlock } from '../components/SettingsPrimitives';
import type { LoadStatus } from '../types';

/** The server moves this about every 15 minutes of use, so "just now" is wide. */
export const lastUsed = (iso: string, now = Date.now()): string => {
  const minutes = Math.floor((now - utcTime(iso)) / 60_000);
  if (minutes < 30) return 'Used just now';
  if (minutes < 60) return `Used ${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Used ${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `Used ${days} day${days === 1 ? '' : 's'} ago`;
};

/** Where this account is signed in, with a way out for each. */
const DevicesSection: React.FC = () => {
  const toast = useToast();
  const { logout } = useAuth();
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [devices, setDevices] = useState<SignedInDevice[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await getDevices();
      setDevices(Array.isArray(response.data) ? response.data : []);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const end = async (device: SignedInDevice) => {
    if (!(await toast.confirm(`${device.device} will have to sign in again.`, { title: 'Sign out this device?', confirmLabel: 'Sign out' }))) return;
    setBusy(true);
    try {
      await signOutDevice(device.id);
      toast.success(`${device.device} is signed out`);
    } catch (error: any) {
      if (error?.response?.status !== 404) toast.error('Could not sign out that device');
    }
    await load();
    setBusy(false);
  };

  const endAll = async () => {
    if (!(await toast.confirm('Every device, including this one, will have to sign in again.', { title: 'Sign out everywhere?', danger: true, confirmLabel: 'Sign out everywhere' }))) return;
    setBusy(true);
    try {
      await logoutEverywhere();
    } catch {
      toast.error('Could not sign out your devices. Try again.');
      setBusy(false);
      return;
    }
    await logout();
  };

  return (
    <section className="card p-5" aria-labelledby="settings-devices-heading">
      <h2 className="label mb-1" id="settings-devices-heading">Signed-in devices</h2>
      {status === 'loading' ? <LoadingBlock label="Loading your devices" />
        : status === 'error' ? <SectionErrorBlock message="Your devices could not be loaded." onRetry={() => { setStatus('loading'); void load(); }} />
          : (
            <ul className="row-list mt-3 mb-4">
              {devices.map(device => (
                <li key={device.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>{device.device}</p>
                    <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>{device.current ? 'This device' : lastUsed(device.last_seen_at)}</p>
                  </div>
                  {!device.current && (
                    <button type="button" className="section-link min-h-[44px] px-2 shrink-0" disabled={busy}
                      onClick={() => { void end(device); }} aria-label={`Sign out ${device.device}`}>
                      Sign out
                    </button>
                  )}
                </li>
              ))}
              {devices.length === 0 && <li className="py-3 text-sm text-muted">Devices appear here as you use Fintrack on them.</li>}
            </ul>
          )}
      <button type="button" className="btn-danger w-full" style={{ minHeight: 44 }} disabled={busy} onClick={() => { void endAll(); }}>
        Sign out everywhere
      </button>
    </section>
  );
};

export default DevicesSection;
