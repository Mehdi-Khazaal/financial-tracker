import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TabProvider } from '../context/TabContext';
import PageTabs from './PageTabs';

const show = (path: string) => render(<MemoryRouter initialEntries={[path]}><TabProvider><PageTabs /></TabProvider></MemoryRouter>);

it('switches the page view by tap and by arrow key', () => {
  show('/transactions');
  const tab = (name: string) => screen.getByRole('tab', { name });
  expect(tab('Timeline')).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(tab('Review'));
  expect(tab('Review')).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(tab('Review'), { key: 'End' });
  expect(tab('Collections')).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(tab('Collections'), { key: 'ArrowRight' });
  expect(tab('Timeline')).toHaveAttribute('aria-selected', 'true');
});

it('draws nothing on a page with one view', () => {
  show('/settings');
  expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
});
