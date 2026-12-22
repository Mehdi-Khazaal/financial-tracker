import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProviders } from './AppProviders';
import { UPDATE_EVENT } from '../../lib/serviceWorker';

vi.mock('../../context/AuthContext', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useAuth: () => ({ user: null, loading: false }),
}));

test('the update notice loads on the first update event and answers that event', async () => {
  render(<MemoryRouter><AppProviders><p>page</p></AppProviders></MemoryRouter>);
  expect(screen.queryByText(/new version of Fintrack/i)).toBeNull();
  act(() => { window.dispatchEvent(new Event(UPDATE_EVENT)); });
  expect(await screen.findByText(/new version of Fintrack/i)).toBeInTheDocument();
});
