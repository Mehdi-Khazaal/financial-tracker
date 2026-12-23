import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import TagEditor from './TagEditor';

const getTags = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/api', () => ({ getTags }));
beforeEach(() => { getTags.mockResolvedValue({ data: [{ name: 'work', count: 4 }, { name: 'gift', count: 1 }] }); });

it('adds a typed tag without its #, and offers the ones in use', async () => {
  const onSave = vi.fn().mockResolvedValue(true);
  render(<TagEditor tags={['gift']} onSave={onSave} />);
  fireEvent.click(screen.getByRole('button', { name: '+ Tag' }));
  expect(await screen.findByRole('button', { name: 'Add tag work' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add tag gift' })).not.toBeInTheDocument();
  const field = screen.getByLabelText('New tag');
  fireEvent.change(field, { target: { value: '#ohio trip' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(['gift', 'ohio trip']));
  await waitFor(() => expect(field).toHaveValue(''));
});

it('does not add a tag twice, whatever its case', () => {
  const onSave = vi.fn();
  render(<TagEditor tags={['Gift']} onSave={onSave} />);
  fireEvent.click(screen.getByRole('button', { name: '+ Tag' }));
  fireEvent.change(screen.getByLabelText('New tag'), { target: { value: 'gift' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(onSave).not.toHaveBeenCalled();
});

it('keeps what was typed when the save fails, and removes on tap', async () => {
  const onSave = vi.fn().mockResolvedValue(false);
  render(<TagEditor tags={['gift']} onSave={onSave} />);
  fireEvent.click(screen.getByRole('button', { name: 'Remove tag gift' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith([]));
  fireEvent.click(screen.getByRole('button', { name: '+ Tag' }));
  fireEvent.change(screen.getByLabelText('New tag'), { target: { value: 'home' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  expect(screen.getByLabelText('New tag')).toHaveValue('home');
});
