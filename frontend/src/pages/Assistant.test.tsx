import { vi } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import api from '../utils/api';
import Assistant from './Assistant';

/**
 * Fin's page against a fake server, at the HTTP layer: what goes over the wire
 * decides whether a question is paid for once or twice.
 */
const mocks = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), confirm: vi.fn() } }));

vi.mock('../context/ToastContext', () => ({ useToast: () => mocks.toast }));
vi.mock('../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PageLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

interface Sent { method: string; url: string; key?: string; body: any }
type Reply = { status: number; data?: unknown; headers?: Record<string, string> } | 'dropped' | 'never';

let sent: Sent[];
let chats: { id: number; title: string; updated_at: string }[];
let threads: Record<number, { role: string; content: string }[]>;
let chatReplies: (Reply | (() => Reply))[];
let executeReplies: Reply[];
let suggestions: Reply;

const answer = (extra = {}) => ({
  status: 200,
  data: { conversation_id: 7, title: 'Q', reply: 'You spent **$42**.', pending_actions: [], visual_blocks: [], ...extra },
});

beforeEach(() => {
  sent = []; chats = []; threads = {}; chatReplies = []; executeReplies = [];
  suggestions = { status: 200, data: { as_of: '2026-12-22', suggestions: [{ label: 'Budget', prompt: 'Why is Dining over budget this month?' }] } };
  Element.prototype.scrollTo = vi.fn() as any;
  Object.values(mocks.toast).forEach(mock => mock.mockClear());
  api.defaults.adapter = (config: any): Promise<any> => {
    const url = config.url as string;
    const method = config.method as string;
    sent.push({ method, url, key: config.headers?.['Idempotency-Key'], body: config.data ? JSON.parse(config.data) : null });
    let reply: Reply = { status: 200, data: [] };
    if (url === '/assistant/suggestions') reply = suggestions;
    else if (url === '/assistant/conversations') reply = { status: 200, data: [...chats] };
    else if (url.startsWith('/assistant/conversations/')) {
      const id = Number(url.split('/').pop());
      reply = { status: 200, data: { id, title: 'Q', messages: threads[id] ?? [] } };
    } else if (url === '/assistant/chat') {
      const next = chatReplies.shift() ?? 'dropped';
      reply = typeof next === 'function' ? next() : next;
    } else if (url === '/assistant/execute') reply = executeReplies.shift() ?? 'dropped';
    if (reply === 'dropped') return Promise.reject(Object.assign(new Error('Network Error'), { config }));
    if (reply === 'never') return new Promise((_, reject) => config.signal?.addEventListener('abort', () => reject(new Error('canceled'))));
    const response = { data: reply.data, status: reply.status, statusText: '', headers: { 'content-type': 'application/json', ...reply.headers }, config };
    return reply.status < 300 ? Promise.resolve(response) : Promise.reject(Object.assign(new Error('failed'), { config, response }));
  };
});

afterEach(() => { vi.useRealTimers(); });

const asked = () => sent.filter(s => s.url === '/assistant/chat');
const open = async () => {
  render(<Assistant />);
  await screen.findByRole('button', { name: /Dining|usual one/ });
};
const type = (text: string) => {
  fireEvent.change(screen.getByLabelText('Message Fin'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
};

test('an empty chat offers the questions of the day, and one tap asks', async () => {
  await open();
  expect(screen.queryByText('Daily briefing')).not.toBeInTheDocument();
  chatReplies = [answer()];
  fireEvent.click(screen.getByRole('button', { name: /Why is Dining over budget/ }));
  expect(await screen.findByText('$42')).toBeInTheDocument();
  expect(asked()[0].body.message).toBe('Why is Dining over budget this month?');
});

test('fixed questions stand in when today\'s cannot be loaded', async () => {
  suggestions = { status: 500 };
  await open();
  expect(screen.getByRole('button', { name: /usual one/ })).toBeInTheDocument();
});

test('Retry repeats the same request under the same key', async () => {
  await open();
  chatReplies = ['dropped', answer()];
  type('How much did I spend?');
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('$42')).toBeInTheDocument();

  const [first, second] = asked();
  expect(first.key).toBeTruthy();
  expect(second).toEqual(first);
  expect(screen.getAllByText('How much did I spend?')).toHaveLength(1);
});

test('a new question gets its own key', async () => {
  await open();
  chatReplies = [answer(), answer()];
  type('One');
  await screen.findByText('$42');
  type('One');
  await waitFor(() => expect(asked()).toHaveLength(2));
  expect(asked()[1].key).not.toBe(asked()[0].key);
});

test('an answer saved behind a dropped line appears by itself, with its card', async () => {
  await open();
  const card = { tool: 'record_transfer', input: { amount: '5' }, summary: 'Record a transfer of $5.00', action_token: 'tok' };
  chatReplies = [
    () => {
      chats = [{ id: 7, title: 'Move five dollars', updated_at: '2026-12-22T00:00:00Z' }];
      threads[7] = [{ role: 'user', content: 'Move five dollars' }, { role: 'assistant', content: 'Ready.' }];
      return { status: 504 };
    },
    answer({ reply: 'Ready.', pending_actions: [card] }),
  ];
  type('Move five dollars');
  expect(await screen.findByText('Record a transfer of $5.00')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  expect(asked()[1]).toEqual(asked()[0]);
});

test('the saved words are shown when the answer cannot be repeated', async () => {
  await open();
  chatReplies = [
    () => {
      chats = [{ id: 7, title: 'Balance?', updated_at: '2026-12-22T00:00:00Z' }];
      threads[7] = [{ role: 'user', content: 'Balance?' }, { role: 'assistant', content: 'Saved words.' }];
      return 'dropped';
    },
    'dropped',
  ];
  type('Balance?');
  expect(await screen.findByText('Saved words.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

test('an older answer to the same words is not taken for this one', async () => {
  chats = [{ id: 7, title: 'Balance?', updated_at: '2026-12-22T00:00:00Z' }];
  threads[7] = [{ role: 'user', content: 'Balance?' }, { role: 'assistant', content: 'Old answer.' }];
  await open();
  type('Balance?');  // a new chat, so chat 7 is not it
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  expect(screen.queryByText('Old answer.')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /^Balance\?/ }));
  await screen.findByText('Old answer.');
  type('Balance?');  // the same chat, asked again
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  expect(screen.getAllByText('Old answer.')).toHaveLength(1);
});

test('while the first try still runs, Retry waits for it', async () => {
  await open();
  chatReplies = ['dropped', { status: 425, headers: { 'retry-after': '3' } }, answer()];
  type('Slow one');
  const retry = await screen.findByRole('button', { name: 'Retry' });
  vi.useFakeTimers();
  fireEvent.click(retry);
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(asked()).toHaveLength(2);
  expect(screen.getByText('Fin is working on it')).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(asked()).toHaveLength(3);
  expect(new Set(asked().map(s => s.key)).size).toBe(1);
  expect(screen.getByText('$42')).toBeInTheDocument();
});

test('the waiting text follows the clock', async () => {
  await open();
  chatReplies = ['never'];
  vi.useFakeTimers();
  type('Long one');
  expect(screen.getByText('Fin is working on it')).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(screen.getByText(/within 100 seconds/)).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(40_000));
  expect(screen.getByText('Finishing with what it has')).toBeInTheDocument();
});

test('a new chat leaves the unfinished question behind', async () => {
  await open();
  chatReplies = ['never'];
  type('Long one');
  fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
  await act(async () => {});
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Message Fin')).toBeEnabled();
});

describe('a change to confirm', () => {
  const card = {
    tool: 'recategorize_transactions', input: { rows: [[1, '-20', 2]] }, action_token: 'tok',
    summary: 'File 1 transaction under "Transport"', details: ['Nov 3, 2026 · UBER · -$20.00 · Dining → Transport'], warning: 'The bank imports it too.',
  };
  const propose = async () => {
    await open();
    chatReplies = [answer({ pending_actions: [card] })];
    type('File it');
    await screen.findByText(card.summary);
  };

  test('the card shows the rows, before and after, and the warning', async () => {
    await propose();
    expect(screen.getByText(card.details[0])).toBeInTheDocument();
    expect(screen.getByText(/The bank imports it too/)).toBeInTheDocument();
  });

  test('confirming again after a dropped line repeats the same request', async () => {
    await propose();
    executeReplies = ['dropped', { status: 200, data: { success: true, message: '1 transaction filed.' } }];
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining('will not run twice')));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    expect(await screen.findByText('1 transaction filed.')).toBeInTheDocument();
    const [first, second] = sent.filter(s => s.url === '/assistant/execute');
    expect(second).toEqual(first);
    expect(screen.queryByText(card.summary)).not.toBeInTheDocument();
  });

  test('a refused change says why and takes the used card away', async () => {
    await propose();
    executeReplies = [{ status: 409, data: { detail: 'This changed after Fin prepared it.' } }];
    fireEvent.click(screen.getByRole('button', { name: 'Confirm change' }));
    expect(await screen.findByText('This changed after Fin prepared it.')).toBeInTheDocument();
    expect(screen.queryByText(card.summary)).not.toBeInTheDocument();
  });
});

const rows = [{ type: 'transaction_list', title: 'Transactions', scope: 'December', source: 'Fintrack ledger', rows: [{ id: 1, label: 'Koi', value: -42.99, date: '2026-12-18' }] }];

test('the rows behind an answer stay closed until they are wanted', async () => {
  await open();
  chatReplies = [answer({ visual_blocks: rows })];
  type('How much did I spend on dining?');
  const line = await screen.findByText('See the numbers behind this');
  expect(line.closest('details')).not.toHaveAttribute('open');
});

test('asking to see the items opens them with the answer', async () => {
  await open();
  chatReplies = [answer({ visual_blocks: rows })];
  type('Show me my dining transactions');
  const line = await screen.findByText('See the numbers behind this');
  expect(line.closest('details')).toHaveAttribute('open');
  expect(screen.getByText('Koi')).toBeInTheDocument();
});

test('the next question can be written while Fin is still working', async () => {
  await open();
  chatReplies = ['never'];
  type('How much did I spend?');
  expect(await screen.findByRole('button', { name: 'Stop response' })).toBeInTheDocument();
  const box = screen.getByLabelText('Message Fin');
  expect(box).toBeEnabled();
  fireEvent.change(box, { target: { value: 'And last month?' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(box).toHaveValue('And last month?');
  expect(asked()).toHaveLength(1);
});
