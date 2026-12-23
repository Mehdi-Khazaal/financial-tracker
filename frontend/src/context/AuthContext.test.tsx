import type { Mock } from 'vitest';
import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './AuthContext';
import { RequireAuth } from '../features/auth/RequireAuth';
import { getMe, logout } from '../utils/api';
import { eraseDeviceCopy, keepDeviceCopy, openDeviceCopy } from '../utils/deviceCopy';

vi.mock('../utils/api', () => ({
  getMe: vi.fn(), login: vi.fn(), signup: vi.fn(), logout: vi.fn(), loginTwoFactor: vi.fn(), clearReadCache: vi.fn(),
  SESSION_ENDED_EVENT: 'fintrack:session-ended',
}));
vi.mock('../utils/deviceCopy', () => ({
  OWNER_KEY: 'ft_device_user', openDeviceCopy: vi.fn(), eraseDeviceCopy: vi.fn(), keepDeviceCopy: vi.fn(),
}));
vi.mock('../utils/mutationQueue', () => ({ setQueueUser: vi.fn() }));

/** Not being able to ask who this is must never look like being signed out. */

const user = { id: 1, username: 'mehdi', email: '', is_verified: true, is_admin: false, created_at: '' };
const Page: React.FC = () => {
  const auth = useAuth();
  return <><p>Hello {auth.user?.username}, {auth.connection}</p><button onClick={() => { void auth.logout(); }}>Out</button></>;
};
const open = async () => {
  render(
    <MemoryRouter initialEntries={['/accounts']}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<p>Login page</p>} />
          <Route path="/accounts" element={<RequireAuth><Page /></RequireAuth>} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  (openDeviceCopy as Mock).mockResolvedValue(null);
  (eraseDeviceCopy as Mock).mockResolvedValue(undefined);
  (keepDeviceCopy as Mock).mockReturnValue(() => {});
  (logout as Mock).mockResolvedValue({});
});
afterEach(() => { vi.useRealTimers(); });

it.each([['a dead connection', new Error('Network Error')], ['a 503', { response: { status: 503 } }]])(
  'retries by itself after %s instead of asking to sign in', async (_name, error) => {
    (getMe as Mock).mockRejectedValueOnce(error).mockResolvedValue({ data: user });
    await open();
    expect(screen.getByRole('heading', { name: /reach the server/ })).toBeInTheDocument();
    expect(screen.queryByText('Login page')).not.toBeInTheDocument();
    expect(eraseDeviceCopy).not.toHaveBeenCalled();
    await wait(2_000);
    expect(screen.getByText('Hello mehdi, ready')).toBeInTheDocument();
  });

it('can be retried by hand', async () => {
  (getMe as Mock).mockRejectedValueOnce(new Error('Network Error')).mockResolvedValue({ data: user });
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Try now' }));
  await wait(1);
  expect(screen.getByText('Hello mehdi, ready')).toBeInTheDocument();
});

it('a 401 signs out and erases the copy, even one already on screen', async () => {
  (openDeviceCopy as Mock).mockResolvedValue(user);
  localStorage.setItem('ft_device_user', '1');
  let reject: (e: unknown) => void = () => {};
  (getMe as Mock).mockReturnValue(new Promise((_, no) => { reject = no; }));
  await open();
  expect(screen.getByText('Hello mehdi, checking')).toBeInTheDocument();
  reject({ response: { status: 401 } });
  await wait(1);
  expect(screen.getByText('Login page')).toBeInTheDocument();
  expect(eraseDeviceCopy).toHaveBeenCalled();
});

it('keeps the saved page up while the server is away', async () => {
  (openDeviceCopy as Mock).mockResolvedValue(user);
  localStorage.setItem('ft_device_user', '1');
  (getMe as Mock).mockRejectedValue({ response: { status: 502 } });
  await open();
  expect(screen.getByText('Hello mehdi, unreachable')).toBeInTheDocument();
});

it('erases the copy of whoever was here before a different user', async () => {
  localStorage.setItem('ft_device_user', '7');
  (getMe as Mock).mockResolvedValue({ data: user });
  await open();
  expect(eraseDeviceCopy).toHaveBeenCalled();
  expect(screen.getByText('Hello mehdi, ready')).toBeInTheDocument();
});

it('erases the copy on sign-out before waiting for the server', async () => {
  (getMe as Mock).mockResolvedValue({ data: user });
  (logout as Mock).mockReturnValue(new Promise(() => {}));
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Out' }));
  await wait(1);
  expect(eraseDeviceCopy).toHaveBeenCalled();
});

it('a sign-out the server missed is sent again, and never signs the person back in', async () => {
  (getMe as Mock).mockResolvedValue({ data: user });
  await open();
  (getMe as Mock).mockClear();
  (logout as Mock).mockRejectedValue(new Error('Network Error'));
  fireEvent.click(screen.getByRole('button', { name: 'Out' }));
  await wait(1);
  expect(screen.queryByText(/Hello mehdi/)).not.toBeInTheDocument();
  expect(localStorage.getItem('ft_sign_out')).toBe('1');

  (logout as Mock).mockResolvedValue({});
  await wait(60_000);
  expect(getMe).not.toHaveBeenCalled();
  expect(localStorage.getItem('ft_sign_out')).toBeNull();
  expect(screen.getByText('Login page')).toBeInTheDocument();
});

it('clears the number on the icon when a different user signs in', async () => {
  const clearAppBadge = vi.fn().mockResolvedValue(undefined);
  Object.assign(navigator, { clearAppBadge });
  localStorage.setItem('ft_device_user', '7');
  (getMe as Mock).mockResolvedValue({ data: user });
  await open();
  expect(clearAppBadge).toHaveBeenCalled();
  delete (navigator as { clearAppBadge?: unknown }).clearAppBadge;
});
