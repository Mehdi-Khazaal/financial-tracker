/**
 * Getting an answer that was already paid for.
 *
 * A question is sent with an idempotency key. If the connection drops, the
 * server usually finishes and saves the answer anyway, so nothing here asks a
 * second time: the same request goes out again under the same key, and the
 * server either says "still working" (425) or repeats the answer it gave.
 */
import {
  assistantChat, assistantGetConversation, assistantListConversations,
  type AssistantChatResponse, type AssistantMessage, type AssistantQuestion,
} from '../../utils/api';

/** Fin stops at 100 seconds, so waiting much longer than that finds nothing. */
const STILL_WORKING_TRIES = 40;
const TITLE_LENGTH = 60;

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(new DOMException('Stopped', 'AbortError')); return; }
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); reject(new DOMException('Stopped', 'AbortError')); };
  signal.addEventListener('abort', stop, { once: true });
});

/** The answer to a question, waiting while an earlier try of it is still running. */
export async function answerFor(question: AssistantQuestion, signal: AbortSignal): Promise<AssistantChatResponse> {
  for (let tries = 1; ; tries += 1) {
    try {
      return (await assistantChat(question, signal)).data;
    } catch (error: any) {
      if (error?.response?.status !== 425 || tries >= STILL_WORKING_TRIES) throw error;
      const seconds = Number(error.response.headers?.['retry-after']) || 3;
      await pause(seconds * 1000, signal);
    }
  }
}

/**
 * The saved chat, when it holds an answer to this question; null when it does
 * not, or when that cannot be told. `askedBefore` is how often the same words
 * were in the chat already, so an older answer is never taken for this one.
 */
export async function findSavedAnswer(
  question: AssistantQuestion, askedBefore: number, knownChats: Set<number> | null,
): Promise<{ id: number; messages: AssistantMessage[] } | null> {
  const { message, conversation_id } = question.body;
  try {
    let id = conversation_id;
    if (id === null) {
      if (!knownChats) return null;
      const title = Array.from(message).slice(0, TITLE_LENGTH).join('');
      const { data } = await assistantListConversations();
      id = data.find(chat => !knownChats.has(chat.id) && chat.title === title)?.id ?? null;
      if (id === null) return null;
    }
    const { messages } = (await assistantGetConversation(id)).data;
    const asked = messages.filter(m => m.role === 'user' && m.content === message).length;
    const answered = messages[messages.length - 1]?.role === 'assistant' && messages[messages.length - 2]?.content === message;
    return answered && asked > askedBefore ? { id, messages } : null;
  } catch {
    return null;
  }
}

/** What to say while waiting. Only what is known: how long it has been, and the limit. */
export function waitingText(seconds: number): string {
  if (seconds < 8) return 'Fin is working on it';
  if (seconds < 30) return 'Still working. Questions that need several lookups take longer';
  if (seconds < 70) return 'Still working. Fin answers within 100 seconds, with what it has by then';
  return 'Finishing with what it has';
}
