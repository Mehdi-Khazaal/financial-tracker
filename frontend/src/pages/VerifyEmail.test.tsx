import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import VerifyEmail from './VerifyEmail';

const api = vi.hoisted(() => ({ verifyEmail: vi.fn(), confirmEmailChange: vi.fn() }));
const auth = vi.hoisted(() => ({ user: { id: 1 }, refresh: vi.fn() }));
vi.mock('../utils/api', () => api);
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));
const open = (path: string) => render(<MemoryRouter initialEntries={[path]}><VerifyEmail /></MemoryRouter>);

beforeEach(() => {
  api.verifyEmail.mockReset().mockResolvedValue({ data: { message: 'Email verified successfully' } });
  api.confirmEmailChange.mockReset().mockResolvedValue({ data: { message: 'Your email has been changed' } });
  auth.refresh.mockReset().mockResolvedValue(undefined);
});

it('opening a change link changes nothing until the button is pressed', async () => {
  open('/verify-email?change=1&token=abc');
  expect(api.verifyEmail).not.toHaveBeenCalled();
  expect(api.confirmEmailChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Use this email' }));
  expect(await screen.findByRole('heading', { name: 'Your email has been changed' })).toBeInTheDocument();
  expect(api.confirmEmailChange).toHaveBeenCalledWith('abc');
  expect(auth.refresh).toHaveBeenCalled();
});

it('verifies a new account by opening the link', async () => {
  open('/verify-email?token=abc');
  expect(await screen.findByRole('heading', { name: 'Email verified successfully' })).toBeInTheDocument();
});

it('says why a link did not work', async () => {
  api.confirmEmailChange.mockRejectedValue({ response: { data: { detail: 'Another account uses that email.' } } });
  open('/verify-email?change=1&token=abc');
  fireEvent.click(screen.getByRole('button', { name: 'Use this email' }));
  expect(await screen.findByText('Another account uses that email.')).toBeInTheDocument();
});
