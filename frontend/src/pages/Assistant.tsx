import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localDayOf, shortDay } from '../utils/date';
import { shouldAutoFocus } from '../utils/device';
import ReactMarkdown from 'react-markdown';
import { answerFor, findSavedAnswer, waitingText } from '../features/assistant/recovery';
import { AppShell, PageLayout } from '../components/layout/AppShell';
import { useToast } from '../context/ToastContext';
import {
  AssistantConversation,
  AssistantMessage,
  AssistantPendingAction,
  AssistantVisualBlock,
  assistantDeleteConversation,
  assistantExecute,
  assistantGetConversation,
  assistantGetSuggestions,
  assistantListConversations,
  newAssistantQuestion,
  type AssistantChatResponse,
  type AssistantQuestion,
  type AssistantSource,
  type AssistantSuggestion,
  type AssistantTier,
  type AssistantUsage,
} from '../utils/api';
import './Assistant.css';

interface ChatMessage extends AssistantMessage {
  id: string;
  blocks?: AssistantVisualBlock[];
  sources?: AssistantSource[];
  tier?: AssistantTier;
  usage?: AssistantUsage;
}

const TIER_LABELS: Record<AssistantTier, string> = {
  quick: 'Quick',
  standard: 'Standard',
  deep: 'Deep',
};

/** Turns cost a fraction of a cent, so show cents until a conversation gets pricey. */
const formatCost = (usd: number): string =>
  usd >= 0.01 ? `$${usd.toFixed(2)}` : `${(usd * 100).toFixed(2)}¢`;

type RequestError = { message: string; kind: 'error' | 'offline' | 'stopped' } | null;

/** Shown when today's questions could not be loaded. */
const SUGGESTIONS: AssistantSuggestion[] = [
  { label: 'This month', prompt: 'How does this month compare with a usual one?' },
  { label: 'Cash', prompt: 'How much can I spend without touching money set aside?' },
  { label: 'Year', prompt: 'What did I earn, spend and keep this year?' },
];

const inThread = (id: number, saved: AssistantMessage[]): ChatMessage[] =>
  saved.map((message, index) => ({ ...message, id: `${id}-${index}` }));

const ACTION_LABELS: Record<string, string> = {
  add_transaction: 'Transaction',
  recategorize_transactions: 'Category',
  mark_one_off: 'One-off',
  record_transfer: 'Transfer',
  set_aside_for_goal: 'Goal money',
  pay_from_goal: 'Paid from a goal',
  add_recurring_bill: 'Recurring bill',
  pause_recurring_bill: 'Recurring bill',
  record_fund_trade: 'Fund',
  add_to_collection: 'Collection',
  add_account: 'Account',
  add_savings_goal: 'Savings goal',
  add_loan: 'Loan',
  set_budget: 'Budget',
  add_rule: 'Rule',
  // A remembered fact is a durable write like any other, so it is confirmed
  // here rather than saved silently inside the model loop.
  save_memory: 'Memory',
};

const FOLLOW_UPS: Record<AssistantVisualBlock['type'], string> = {
  metric_grid: 'Break down my balances',
  category_breakdown: 'Show the transactions behind this',
  transaction_list: 'Summarize this activity',
  progress_list: 'Which savings goal needs attention?',
  account_list: 'Compare these accounts',
  cashflow_trend: 'Explain the biggest monthly change',
};

const iconPaths = {
  history: 'M4 5h12M4 10h12M4 15h12',
  plus: 'M10 3v14M3 10h14',
  trash: 'M4 6h12M8 6V4h4v2m-6 0 1 11h6l1-11M8 9v5m4-5v5',
  send: 'M3 3l14 7-14 7 2-7-2-7zm2 7h7',
  stop: 'M6 6h8v8H6z',
  close: 'M5 5l10 10M15 5L5 15',
  retry: 'M15.5 7A6 6 0 106 15.2M15.5 7V3m0 4h-4',
  spark: 'M10 2.5l1 3.1a4 4 0 002.6 2.6l3.1 1-3.1 1a4 4 0 00-2.6 2.6l-1 3.2-1-3.2a4 4 0 00-2.6-2.6l-3.1-1 3.1-1A4 4 0 009 5.6l1-3.1z',
};

const Icon: React.FC<{ name: keyof typeof iconPaths; size?: number }> = ({ name, size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={iconPaths[name]} />
  </svg>
);

const currency = (value: number, currencyCode = 'USD') => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currencyCode, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `$${value.toLocaleString()}`;
  }
};

const AssistantReply: React.FC<{ content: string }> = ({ content }) => (
  <ReactMarkdown
    allowedElements={['p', 'strong', 'em', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'code', 'pre', 'a', 'br', 'hr']}
    components={{
      a: ({ href, children }) => (
        <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
      ),
    }}
  >
    {content}
  </ReactMarkdown>
);

const VisualBlock: React.FC<{ block: AssistantVisualBlock; onFollowUp: (prompt: string) => void }> = ({ block, onFollowUp }) => {
  const rows = block.rows ?? [];
  const trendMax = Math.max(1, ...rows.flatMap(row => [row.income ?? 0, row.spending ?? 0]));
  return (
    <section className="assistant-data-block" aria-label={block.title}>
      <div className="assistant-data-heading">
        <div>
          <h3>{block.title}</h3>
          <p>{block.scope}</p>
        </div>
        {typeof block.total === 'number' && <strong className="value-display">{currency(block.total)}</strong>}
      </div>

      {block.type === 'metric_grid' && (
        <dl className="assistant-metric-grid">
          {(block.metrics ?? []).map(metric => (
            <div key={metric.label}>
              <dt>{metric.label}</dt>
              <dd className="value-display">{metric.format === 'currency' ? currency(metric.value) : metric.value.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      )}

      {block.type === 'category_breakdown' && (
        <div className="assistant-breakdown">
          {rows.length ? rows.map((row, index) => (
            <div className="assistant-breakdown-row" key={`${row.label}-${index}`}>
              <div className="assistant-row-copy"><span>{row.label}</span><strong>{currency(row.value)}</strong></div>
              <div className="assistant-bar" role="img" aria-label={`${Math.round((row.share ?? 0) * 100)} percent`}>
                <span style={{ width: `${Math.max(2, (row.share ?? 0) * 100)}%`, background: `var(--cat-${(index % 8) + 1})` }} />
              </div>
            </div>
          )) : <p className="assistant-data-empty">No spending matched this period.</p>}
        </div>
      )}

      {['transaction_list', 'account_list'].includes(block.type) && (
        <div className="assistant-ledger-list">
          {rows.length ? rows.map((row, index) => (
            <div className="assistant-ledger-row" key={row.id ?? `${row.label}-${index}`}>
              <div><strong>{row.label}</strong><span>{row.detail ?? row.date ?? ''}</span></div>
              <span className={`font-mono ${block.type === 'transaction_list' && row.value < 0 ? 'is-negative' : ''}`}>
                {currency(row.value, row.currency)}
              </span>
            </div>
          )) : <p className="assistant-data-empty">No records matched this request.</p>}
        </div>
      )}

      {block.type === 'progress_list' && (
        <div className="assistant-progress-list">
          {rows.length ? rows.map((row, index) => {
            const progress = row.target ? Math.min(100, Math.max(0, row.value / row.target * 100)) : 0;
            return (
              <div key={row.id ?? `${row.label}-${index}`} className="assistant-progress-row">
                <div className="assistant-row-copy"><span>{row.label}</span><strong>{currency(row.value)} / {currency(row.target ?? 0)}</strong></div>
                <div className="assistant-bar"><span style={{ width: `${progress}%` }} /></div>
                {row.date && <small>Target date {row.date}</small>}
              </div>
            );
          }) : <p className="assistant-data-empty">No savings goals are set up yet.</p>}
        </div>
      )}

      {block.type === 'cashflow_trend' && (
        <div className="assistant-trend" role="img" aria-label="Monthly income and spending comparison">
          <div className="assistant-trend-plot">
            {rows.map((row, index) => (
              <div className="assistant-trend-month" key={`${row.label}-${index}`}>
                <div className="assistant-trend-bars">
                  <span className="is-income" style={{ height: `${Math.max(2, (row.income ?? 0) / trendMax * 100)}%` }} title={`Income ${currency(row.income ?? 0)}`} />
                  <span className="is-spending" style={{ height: `${Math.max(2, (row.spending ?? 0) / trendMax * 100)}%` }} title={`Spending ${currency(row.spending ?? 0)}`} />
                </div>
                <span>{row.label?.slice(5)}</span>
              </div>
            ))}
          </div>
          <div className="assistant-trend-legend"><span><i className="is-income" />Income</span><span><i className="is-spending" />Spending</span></div>
        </div>
      )}

      <footer className="assistant-data-footer">
        <span>{block.source}</span>
        <button type="button" onClick={() => onFollowUp(FOLLOW_UPS[block.type])}>{FOLLOW_UPS[block.type]}</button>
      </footer>
    </section>
  );
};

/** They asked for the items themselves, so the rows open with the answer. */
const wantsToSee = (question?: string) => /\b(show|list|see|which transactions|what transactions)\b/i.test(question ?? '');

/** The rows Fin looked up: one closed line under the answer, there to check it. */
const Evidence: React.FC<{ blocks: AssistantVisualBlock[]; open: boolean; onFollowUp: (prompt: string) => void }> = ({ blocks, open, onFollowUp }) => (
  <details className="assistant-evidence" open={open}>
    <summary>See the numbers behind this</summary>
    {blocks.map((block, index) => <VisualBlock block={block} onFollowUp={onFollowUp} key={`${block.type}-${index}`} />)}
  </details>
);

const Assistant: React.FC = () => {
  const toast = useToast();
  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Null while loading: showing the fixed ones first would swap them under a finger.
  const [suggestions, setSuggestions] = useState<AssistantSuggestion[] | null>(null);
  const [pending, setPending] = useState<AssistantPendingAction[]>([]);
  const [executingToken, setExecutingToken] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(waitingText(0));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [requestError, setRequestError] = useState<RequestError>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** The last question, kept as sent so Retry repeats it instead of asking anew. */
  const questionRef = useRef<AssistantQuestion | null>(null);
  /** Ids of the saved chats, once known. Tells a new chat from an old one of the same name. */
  const knownChatsRef = useRef<Set<number> | null>(null);

  const loadConversations = useCallback(async () => {
    try {
      const { data } = await assistantListConversations();
      setConversations(data);
      knownChatsRef.current = new Set(data.map(chat => chat.id));
    } catch {
      // Chat remains usable when history is temporarily unavailable.
    }
  }, []);

  const loadSuggestions = useCallback(async () => {
    try {
      const { data } = await assistantGetSuggestions();
      setSuggestions(data.suggestions?.length ? data.suggestions : SUGGESTIONS);
    } catch {
      setSuggestions(SUGGESTIONS);
    }
  }, []);

  useEffect(() => { loadConversations(); loadSuggestions(); }, [loadSuggestions, loadConversations]);

  useEffect(() => {
    if (!loading) return;
    const started = Date.now();
    setProgress(waitingText(0));
    const timer = window.setInterval(() => setProgress(waitingText((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [loading]);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => { window.removeEventListener('online', goOnline); window.removeEventListener('offline', goOffline); };
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !messages.length) return;
    // An answer is read from its start: the question goes to the top. Anything
    // else (a question just sent, an error) shows at the bottom.
    const questions = scroller.querySelectorAll<HTMLElement>('.assistant-message.is-user');
    const question = questions[questions.length - 1];
    const last = messages[messages.length - 1];
    const outcome = /^(confirmed|refused)-/.test(String(last.id));
    const answered = !loading && !requestError && last.role === 'assistant' && !outcome;
    const top = answered && question
      ? scroller.scrollTop + question.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12
      : scroller.scrollHeight;
    scroller.scrollTo({ top, behavior: 'smooth' });
  }, [messages, loading, requestError]);

  // The iPhone slides the page up to show the box above the keyboard, though
  // this page already fits above it. Slide it back, or the chat is off screen.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const settle = () => {
      if (document.activeElement !== inputRef.current) return;
      if (window.scrollY > 0) window.scrollTo(0, 0);
    };
    viewport.addEventListener('resize', settle);
    return () => viewport.removeEventListener('resize', settle);
  }, []);

  useEffect(() => {
    const textarea = inputRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 128)}px`;
  }, [input]);

  const closeHistory = useCallback(() => {
    setHistoryOpen(false);
    requestAnimationFrame(() => historyButtonRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const drawer = drawerRef.current;
    drawer?.querySelector<HTMLElement>('button')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeHistory();
      if (event.key !== 'Tab' || !drawer) return;
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>('button:not([disabled])'));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeHistory, historyOpen]);

  useEffect(() => () => abortRef.current?.abort(), []);

  /** Stops waiting for an answer that belongs to the chat being left. It is saved there. */
  const leaveQuestion = () => {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    questionRef.current = null;
    setLoading(false);
  };

  const openConversation = async (id: number) => {
    closeHistory();
    if (id === activeId) return;
    try {
      const { data } = await assistantGetConversation(id);
      leaveQuestion();
      setActiveId(id);
      setMessages(inThread(id, data.messages));
      setPending([]);
      setRequestError(null);
    } catch {
      toast.error('Could not open that chat');
    }
  };

  const newChat = () => {
    leaveQuestion();
    setActiveId(null);
    setMessages([]);
    setPending([]);
    setRequestError(null);
    setHistoryOpen(false);
    if (shouldAutoFocus()) requestAnimationFrame(() => inputRef.current?.focus());
  };

  const removeConversation = async (id: number) => {
    try {
      await assistantDeleteConversation(id);
      if (id === activeId) newChat();
      await loadConversations();
    } catch {
      toast.error('Could not delete chat');
    }
  };

  const showAnswer = useCallback((data: AssistantChatResponse) => {
    questionRef.current = null;
    setActiveId(data.conversation_id);
    setMessages(previous => [...previous, {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content: data.reply,
      blocks: data.visual_blocks ?? [],
      sources: data.sources ?? [],
      tier: data.tier,
      usage: data.usage,
    }]);
    setPending(data.pending_actions ?? []);
    loadConversations();
  }, [loadConversations]);

  /** Sends a question, or the same one again. `askedBefore` counts it in the thread already. */
  const ask = useCallback(async (question: AssistantQuestion, askedBefore: number) => {
    const controller = new AbortController();
    const stopped = () => {
      // Not when another chat took over: its thread has nothing to do with this.
      if (abortRef.current === controller) setRequestError({ kind: 'stopped', message: 'Fin may still finish it. Retry shows that answer.' });
    };
    abortRef.current = controller;
    questionRef.current = question;
    setRequestError(null);
    setLoading(true);
    try {
      showAnswer(await answerFor(question, controller.signal));
    } catch (error: any) {
      if (controller.signal.aborted) { stopped(); return; }
      const status = error?.response?.status;
      // The server refused this question for good; asking again needs a new one.
      if (status === 409) questionRef.current = newAssistantQuestion(question.body.message, question.body.conversation_id);
      // No answer, or a gateway's: Fin may have finished after the line dropped.
      if (!status || status >= 500 || status === 409) {
        const saved = await findSavedAnswer(question, askedBefore, knownChatsRef.current);
        if (controller.signal.aborted) { stopped(); return; }
        if (saved) {
          try {
            // Asked again with its key, the server repeats the whole answer, cards included.
            if (status === 409) throw error;
            showAnswer(await answerFor(question, controller.signal));
          } catch {
            if (controller.signal.aborted) { stopped(); return; }
            questionRef.current = null;
            setActiveId(saved.id);
            setMessages(inThread(saved.id, saved.messages));
            loadConversations();
          }
          return;
        }
      }
      const detail = error?.response?.data?.detail;
      setRequestError({
        kind: navigator.onLine ? 'error' : 'offline',
        message: typeof detail === 'string' ? detail : 'No answer arrived. Retry picks up the same question.',
      });
    } finally {
      if (abortRef.current === controller) { abortRef.current = null; setLoading(false); }
    }
  }, [loadConversations, showAnswer]);

  const send = useCallback((text?: string) => {
    const content = (text ?? input).trim();
    if (!content || loading) return;
    const askedBefore = messages.filter(message => message.role === 'user' && message.content === content).length;
    const question = newAssistantQuestion(content, activeId);
    setInput('');
    // On a phone the keyboard makes room for the answer.
    if (!shouldAutoFocus()) inputRef.current?.blur();
    setPending([]);
    setMessages(previous => [...previous, { id: `user-${Date.now()}`, role: 'user', content }]);
    if (!navigator.onLine) {
      questionRef.current = question;
      setRequestError({ kind: 'offline', message: 'You are offline. Reconnect to ask Fin.' });
      return;
    }
    void ask(question, askedBefore);
  }, [activeId, ask, input, loading, messages]);

  const stop = () => abortRef.current?.abort();

  const retryLastPrompt = () => {
    const question = questionRef.current;
    if (!question || loading) return;
    const asked = messages.filter(message => message.role === 'user' && message.content === question.body.message).length;
    void ask(question, asked - 1);
  };

  const confirmAction = async (action: AssistantPendingAction) => {
    setExecutingToken(action.action_token);
    try {
      const { data } = await assistantExecute(action, activeId);
      setPending(previous => previous.filter(item => item.action_token !== action.action_token));
      setMessages(previous => [...previous, { id: `confirmed-${Date.now()}`, role: 'assistant', content: data.message }]);
      toast.success(data.message);
      loadSuggestions();
    } catch (error: any) {
      const { status, data } = error?.response ?? {};
      const detail = typeof data?.detail === 'string' ? data.detail : null;
      if (detail && status >= 400 && status < 500 && status !== 429 && status !== 425) {
        // The card is used up, so it goes; the reason stays in the chat.
        setPending(previous => previous.filter(item => item.action_token !== action.action_token));
        setMessages(previous => [...previous, { id: `refused-${Date.now()}`, role: 'assistant', content: detail }]);
      } else {
        toast.error(detail || 'No answer arrived. Confirm again; it will not run twice.');
      }
    } finally {
      setExecutingToken(null);
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };

  const isEmpty = messages.length === 0;
  const statusText = useMemo(() => loading ? 'Fin is working' : online ? 'Connected to your ledger' : 'Offline', [loading, online]);

  /** Running spend for this conversation. Only covers turns from this session —
   *  reloading a saved chat starts the tally over, since usage is not persisted. */
  const conversationSpend = useMemo(() => {
    let cost = 0, searches = 0, turns = 0, cacheRead = 0, fullInput = 0;
    for (const message of messages) {
      if (!message.usage) continue;
      turns += 1;
      cost += message.usage.estimated_cost_usd;
      searches += message.usage.web_searches;
      cacheRead += message.usage.cache_read_tokens;
      fullInput += message.usage.input_tokens;
    }
    const billed = cacheRead + fullInput;
    return {
      turns, cost, searches,
      cacheHitPct: billed ? Math.round((cacheRead / billed) * 100) : 0,
    };
  }, [messages]);

  return (
    <AppShell>
      <PageLayout scrollRegion="contained" className="assistant-page">
        <div className="assistant-workspace">
          {historyOpen && <button type="button" className="assistant-drawer-backdrop" aria-label="Close chat history" onClick={closeHistory} />}
          <aside
            ref={drawerRef}
            className={`assistant-rail ${historyOpen ? 'is-open' : ''}`}
            aria-label="Chat history"
            aria-modal={historyOpen ? true : undefined}
            role={historyOpen ? 'dialog' : undefined}
          >
            <div className="assistant-rail-header">
              <button type="button" className="assistant-new-chat pressable" onClick={newChat}><Icon name="plus" size={18} /> New chat</button>
              <button type="button" className="assistant-icon-button assistant-close-drawer" onClick={closeHistory} aria-label="Close history"><Icon name="close" /></button>
            </div>
            <div className="assistant-history app-scrollbar">
              {conversations.map(conversation => (
                <div className={`assistant-history-row ${conversation.id === activeId ? 'is-active' : ''}`} key={conversation.id}>
                  <button type="button" onClick={() => openConversation(conversation.id)} aria-current={conversation.id === activeId ? 'true' : undefined}>
                    <span>{conversation.title || 'Untitled chat'}</span>
                    <time>{shortDay(localDayOf(conversation.updated_at))}</time>
                  </button>
                  <button type="button" className="assistant-delete-chat" onClick={() => removeConversation(conversation.id)} aria-label={`Delete ${conversation.title || 'chat'}`} title="Delete chat"><Icon name="trash" size={17} /></button>
                </div>
              ))}
              {!conversations.length && <p className="assistant-history-empty">Your conversations will appear here.</p>}
            </div>
          </aside>

          <section className="assistant-chat" aria-label="Fin financial assistant">
            <header className="assistant-header">
              <button ref={historyButtonRef} type="button" className="assistant-icon-button assistant-history-trigger" onClick={() => setHistoryOpen(true)} aria-label="Open chat history" aria-expanded={historyOpen}><Icon name="history" /></button>
              <div className="assistant-mark"><Icon name="spark" size={17} /></div>
              <div className="assistant-title">
                <h1>Fin</h1>
                <p><span className={`assistant-status-dot ${online ? '' : 'is-offline'}`} />{statusText}</p>
              </div>
            </header>

            <div ref={scrollRef} className="assistant-scroll app-scrollbar" role="log" aria-live="polite" aria-relevant="additions" aria-busy={loading}>
              <div className="assistant-thread">
                {isEmpty && (
                  <section className="assistant-start" aria-labelledby="assistant-start-title">
                    <h2 id="assistant-start-title">What’s on your mind?</h2>
                    <p>Ask me anything about your money. I’ll check your numbers and tell you what I’d do.</p>
                    <div className="assistant-suggestions" role="group" aria-label="Suggested questions" aria-busy={!suggestions}>
                      {suggestions?.map(suggestion => (
                        <button type="button" key={suggestion.prompt} onClick={() => send(suggestion.prompt)}>
                          <span>{suggestion.label}</span>{suggestion.prompt}
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                {messages.map((message, position) => (
                  <article className={`assistant-message is-${message.role}`} key={message.id} aria-label={`${message.role === 'user' ? 'You' : 'Fin'} said`}>
                    {message.role === 'assistant' && (
                      <span className="assistant-message-name">
                        Fin
                        {message.usage && message.tier && (
                          <em
                            className={`assistant-tier is-${message.tier}`}
                            title={
                              `${TIER_LABELS[message.tier]} · ${message.usage.model}\n` +
                              `${message.usage.input_tokens} in / ${message.usage.output_tokens} out\n` +
                              `${message.usage.cache_read_tokens} from cache (${message.usage.cache_hit_rate_pct}% hit)` +
                              (message.usage.web_searches ? `\n${message.usage.web_searches} web search(es)` : '')
                            }
                          >
                            {TIER_LABELS[message.tier]} · {formatCost(message.usage.estimated_cost_usd)}
                          </em>
                        )}
                      </span>
                    )}
                    <div className="assistant-bubble">
                      {message.role === 'assistant' ? <AssistantReply content={message.content} /> : message.content}
                    </div>
                    {!!message.blocks?.length && (
                      <Evidence blocks={message.blocks} open={wantsToSee(messages[position - 1]?.content)} onFollowUp={send} />
                    )}
                    {!!message.sources?.length && (
                      <footer className="assistant-sources" aria-label="Sources">
                        <span>Sources</span>
                        <ul>
                          {message.sources.map(source => (
                            <li key={source.url}>
                              <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>
                            </li>
                          ))}
                        </ul>
                      </footer>
                    )}
                  </article>
                ))}

                {pending.map(action => (
                  <section className="assistant-confirmation" key={action.action_token} aria-label={`Confirm ${ACTION_LABELS[action.tool] || 'change'}`}>
                    <div className="assistant-confirmation-heading"><span>Approval required</span><strong>{ACTION_LABELS[action.tool] || action.tool}</strong></div>
                    <p>{action.summary}</p>
                    {!!action.details?.length && (
                      <ul className="assistant-confirmation-details">
                        {action.details.map((line, index) => <li key={index}>{line}</li>)}
                      </ul>
                    )}
                    {action.warning && <p className="assistant-confirmation-warning"><strong>Check first.</strong> {action.warning}</p>}
                    <div>
                      <button type="button" className="assistant-confirm" disabled={executingToken === action.action_token} onClick={() => confirmAction(action)}>{executingToken === action.action_token ? 'Saving...' : 'Confirm change'}</button>
                      <button type="button" className="assistant-dismiss" disabled={executingToken === action.action_token} onClick={() => setPending(previous => previous.filter(item => item.action_token !== action.action_token))}>Dismiss</button>
                    </div>
                  </section>
                ))}

                {loading && <div className="assistant-thinking" role="status"><span /><span /><span /><p>{progress}</p></div>}
                {requestError && (
                  <div className={`assistant-error is-${requestError.kind}`} role="alert">
                    <div><strong>{requestError.kind === 'offline' ? 'Connection unavailable' : requestError.kind === 'stopped' ? 'Response stopped' : 'Could not complete request'}</strong><span>{requestError.message}</span></div>
                    <button type="button" onClick={retryLastPrompt} disabled={!online}><Icon name="retry" size={17} /> Retry</button>
                  </div>
                )}
              </div>
            </div>

            <footer className="assistant-composer-shell">
              {!online && <div className="assistant-offline-banner" role="status">Offline. Your message stays here until you reconnect.</div>}
              {conversationSpend.turns > 0 && (
                <div className="assistant-spend" role="status">
                  {conversationSpend.turns} {conversationSpend.turns === 1 ? 'reply' : 'replies'} this chat
                  {' · '}{formatCost(conversationSpend.cost)}
                  {conversationSpend.searches > 0 && ` · ${conversationSpend.searches} search${conversationSpend.searches === 1 ? '' : 'es'}`}
                  {' · '}{conversationSpend.cacheHitPct}% served from cache
                </div>
              )}
              <div className="assistant-composer">
                <textarea
                  ref={inputRef}
                  value={input}
                  onChange={event => setInput(event.target.value)}
                  onKeyDown={onKeyDown}
                  rows={1}
                  maxLength={4000}
                  placeholder="Ask about your money"
                  aria-label="Message Fin"
                />
                {loading ? (
                  <button type="button" className="assistant-send is-stop" onClick={stop} aria-label="Stop response" title="Stop response"><Icon name="stop" /></button>
                ) : (
                  <button type="button" className="assistant-send" onClick={() => send()} disabled={!input.trim() || !online} aria-label="Send message" title="Send message"><Icon name="send" /></button>
                )}
              </div>
              <p>Fin reads your ledger. Changes require your confirmation.</p>
            </footer>
          </section>
        </div>
      </PageLayout>
    </AppShell>
  );
};

export default Assistant;
