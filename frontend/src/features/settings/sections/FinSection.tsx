import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { assistantDeleteMemory, assistantListMemories, type AssistantMemory } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { LoadingBlock, SectionErrorBlock } from '../components/SettingsPrimitives';
import type { LoadStatus } from '../types';

/** What Fin remembers between chats, each with a way to forget it. */
const FinSection: React.FC = () => {
  const toast = useToast();
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [memories, setMemories] = useState<AssistantMemory[]>([]);
  const [busy, setBusy] = useState<number | null>(null);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const response = await assistantListMemories();
      setMemories(Array.isArray(response.data) ? response.data : []);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const forget = async (memory: AssistantMemory) => {
    if (!(await toast.confirm(`“${memory.content}”`, { title: 'Forget this?', danger: true, confirmLabel: 'Forget' }))) return;
    setBusy(memory.id);
    try {
      await assistantDeleteMemory(memory.id);
      setMemories(rows => rows.filter(row => row.id !== memory.id));
      toast.success('Forgotten');
    } catch (error: any) {
      if (error?.response?.status === 404) setMemories(rows => rows.filter(row => row.id !== memory.id));
      else toast.error('Fin could not forget that. Try again.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card p-5" aria-labelledby="settings-fin-heading">
      <h2 className="label mb-1" id="settings-fin-heading">What Fin remembers</h2>
      <p className="text-sm mb-3" style={{ color: 'var(--muted)' }}>
        Things you told Fin that are worth knowing next time. Your transactions are not copied here.
      </p>
      {status === 'loading' ? <LoadingBlock label="Loading what Fin remembers" />
        : status === 'error' ? <SectionErrorBlock message="This could not be loaded." onRetry={() => { void load(); }} />
          : memories.length === 0 ? <p className="text-sm py-3" style={{ color: 'var(--muted)' }}>Nothing yet. Tell Fin “remember that…” and it shows up here.</p>
            : (
              <ul className="row-list">
                {memories.map(memory => (
                  <li key={memory.id} className="py-3 flex items-center justify-between gap-3">
                    <p className="text-sm min-w-0 break-words" style={{ color: 'var(--fg)' }}>{memory.content}</p>
                    <button type="button" className="btn-text-danger shrink-0" style={{ minHeight: 44 }} disabled={busy !== null}
                      onClick={() => { void forget(memory); }} aria-label={`Forget: ${memory.content}`}>
                      Forget
                    </button>
                  </li>
                ))}
              </ul>
            )}
      <Link to="/assistant" className="section-link inline-flex items-center min-h-[44px] mt-2">Talk to Fin →</Link>
    </section>
  );
};

export default FinSection;
