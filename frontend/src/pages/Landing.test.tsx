import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockPolicy = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ getSignupPolicy: () => mockPolicy() }));

import Landing from './Landing';

describe('Landing', () => {
  beforeEach(() => { mockPolicy.mockResolvedValue({ data: { open: true, invite_required: false } }); });

  it('offers only sign in when sign-ups are closed', async () => {
    mockPolicy.mockResolvedValue({ data: { open: false, invite_required: false } });
    render(<MemoryRouter><Landing /></MemoryRouter>);
    expect(await screen.findByText(/sign-ups are closed/i)).toBeInTheDocument();
    expect(screen.queryAllByRole('link').filter(a => a.getAttribute('href') === '/signup')).toEqual([]);
    expect(screen.getAllByRole('link', { name: /sign in/i }).length).toBeGreaterThan(0);
  });

  it('still offers sign-up when the policy cannot be read', async () => {
    mockPolicy.mockRejectedValue(new Error('offline'));
    render(<MemoryRouter><Landing /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('link', { name: /create account/i })).toBeInTheDocument());
  });

  it('leads with the product question and offers both doors', async () => {
    render(<MemoryRouter><Landing /></MemoryRouter>);

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/where does your money stand/i);
    expect(await screen.findByRole('link', { name: /create account/i })).toHaveAttribute('href', '/signup');
    expect(screen.getByRole('link', { name: /start tracking/i })).toHaveAttribute('href', '/signup');
    expect(screen.getAllByRole('link', { name: /sign in|i have an account/i }).length).toBeGreaterThan(0);
  });

  it('links the legal pages from the footer', () => {
    render(<MemoryRouter><Landing /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
  });

  it('labels the example numbers as an example', () => {
    render(<MemoryRouter><Landing /></MemoryRouter>);
    expect(screen.getByText(/net worth · example/i)).toBeInTheDocument();
  });
});
