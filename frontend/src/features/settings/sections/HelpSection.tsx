import React from 'react';
import { Link } from 'react-router-dom';

const ANSWERS: readonly { question: string; answer: string }[] = [
  { question: 'Why is a purchase missing?', answer: 'Banks send a purchase once it has settled, which takes one to three days. Until then it is not in Fintrack. If it is older than that, open Connections and check the bank.' },
  { question: 'What does “available to spend” mean?', answer: 'What is in checking and cash, without the money you set aside for goals. Savings, investments and card balances are not part of it.' },
  { question: 'How do I file a store the same way every time?', answer: 'Open the transaction and choose “Always file or rename…”. That starts a rule. A rule can also show a nicer name for the store.' },
  { question: 'How do I keep a trip together?', answer: 'Make a collection under Transactions and add the purchases to it. For something smaller, a tag on each purchase is enough, and search finds it.' },
  { question: 'I am waiting for a refund. Can Fintrack watch for it?', answer: 'Open the purchase and choose “Expecting a refund”. It waits in Review, and Fintrack points at the deposit when it arrives.' },
  { question: 'How do I pay for something from a goal?', answer: 'Open the purchase and choose “Pay from a goal”. The goal goes down and the purchase still counts in its month.' },
  { question: 'Why does the app icon show a number?', answer: 'That many transactions have no category. Open Review to file them.' },
  { question: 'I do not get notifications on my iPhone.', answer: 'Add Fintrack to your Home Screen and open it from there, then turn on Push notifications under Notifications and send a test. During quiet hours alerts wait until they end.' },
];

const NEW: readonly string[] = [
  'Settings in clear sections, with a switch for every alert and quiet hours at night.',
  'See the devices you are signed in on. Signing out of one no longer signs out the others.',
  'Notes and tags on transactions, and search finds both.',
  'Rules can show a nicer name for a store.',
  'Keep track of refunds you are waiting for.',
  'Rename, recolour or delete the categories Fintrack started you with.',
];

/** Short answers, what changed, and which version this is. */
const HelpSection: React.FC = () => (
  <div className="space-y-6">
    <section className="card p-5" aria-labelledby="settings-help-heading">
      <h2 className="label mb-3" id="settings-help-heading">Questions</h2>
      <div className="row-list">
        {ANSWERS.map(({ question, answer }) => (
          <details key={question} className="py-1">
            <summary className="text-sm font-medium cursor-pointer py-3" style={{ color: 'var(--fg)' }}>{question}</summary>
            <p className="text-sm pb-3" style={{ color: 'var(--muted)' }}>{answer}</p>
          </details>
        ))}
      </div>
      <Link to="/assistant" className="section-link inline-flex items-center min-h-[44px] mt-2">Ask Fin something else →</Link>
    </section>
    <section className="card p-5" aria-labelledby="settings-new-heading">
      <h2 className="label mb-3" id="settings-new-heading">What&apos;s new</h2>
      <ul className="list-disc pl-5 space-y-1.5 text-sm" style={{ color: 'var(--fg)' }}>
        {NEW.map(line => <li key={line}>{line}</li>)}
      </ul>
    </section>
    <p className="text-xs flex flex-wrap items-center gap-x-4" style={{ color: 'var(--muted)' }}>
      <Link to="/privacy" className="section-link inline-flex items-center min-h-[44px]">Privacy</Link>
      <Link to="/terms" className="section-link inline-flex items-center min-h-[44px]">Terms</Link>
      <span>Version {__APP_VERSION__}</span>
    </p>
  </div>
);

export default HelpSection;
