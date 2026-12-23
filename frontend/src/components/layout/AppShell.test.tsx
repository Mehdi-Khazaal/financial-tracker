import { vi } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AppShell, PageLayout } from './AppShell';
import { CONTEXT_TABS } from './routeLayout';

vi.mock('../Navigation', () => ({ default: () => null }));

it('uses the document scroll region by default, which carries the bottom padding', () => {
  render(<AppShell><PageLayout><p>content</p></PageLayout></AppShell>);
  const main = screen.getByRole('main');
  expect(main).toHaveClass('app-page-layout--document');
  expect(main).toHaveAttribute('data-scroll-region', 'document');
});

it('keeps the dashboard Overview/Analytics switch registered', () => {
  expect(CONTEXT_TABS['/'].map(t => t.value)).toEqual(['overview', 'analytics']);
});
