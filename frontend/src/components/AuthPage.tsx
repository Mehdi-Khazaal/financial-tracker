import React, { useId, useState } from 'react';
import LogoMark from './LogoMark';

/**
 * The frame around signing in, signing up and the email links: the same
 * wordmark, type and controls as the app, one column, no box.
 */
interface Props {
  title: string;
  intro?: React.ReactNode;
  error?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

const AuthPage: React.FC<Props> = ({ title, intro, error, children, footer }) => (
  <main className="min-h-dvh flex flex-col px-5" style={{ backgroundColor: 'var(--bg)', color: 'var(--fg)' }}>
    <div className="w-full max-w-sm mx-auto my-auto py-10 fade-in">
      <div className="flex items-center gap-3 mb-10">
        <LogoMark size={32} />
        <span className="text-base font-semibold" style={{ letterSpacing: '-0.01em' }}>Fintrack</span>
      </div>
      <h1 className="font-semibold" style={{ fontSize: '1.75rem', lineHeight: 1.15, letterSpacing: '-0.025em' }}>{title}</h1>
      {intro && <p className="text-sm mt-2" style={{ color: 'var(--muted)' }}>{intro}</p>}
      {error && (
        <p role="alert" className="text-sm mt-5 pl-3" style={{ color: 'var(--neg)', borderLeft: '2px solid var(--neg)' }}>{error}</p>
      )}
      <div className="mt-7">{children}</div>
      {footer && <div className="mt-8 pt-5 text-sm" style={{ borderTop: '1px solid var(--line)', color: 'var(--muted)' }}>{footer}</div>}
    </div>
  </main>
);

type FieldProps = React.InputHTMLAttributes<HTMLInputElement> & { label: string; aside?: React.ReactNode };

export const AuthField: React.FC<FieldProps> = ({ label, aside, id, className = '', ...input }) => {
  const generated = useId();
  const inputId = id ?? generated;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label className="form-label" htmlFor={inputId}>{label}</label>
        {aside}
      </div>
      <input id={inputId} className={`input-dark ${className}`} {...input} />
    </div>
  );
};

/** A password with a button to read what was typed. */
export const PasswordField: React.FC<Omit<FieldProps, 'type'>> = ({ label, aside, id, ...input }) => {
  const generated = useId();
  const inputId = id ?? generated;
  const [shown, setShown] = useState(false);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <label className="form-label" htmlFor={inputId}>{label}</label>
        {aside}
      </div>
      <div className="relative">
        <input id={inputId} className="input-dark" style={{ paddingRight: 72 }} {...input} type={shown ? 'text' : 'password'} />
        <button type="button" onClick={() => setShown(v => !v)} aria-label={shown ? 'Hide password' : 'Show password'}
          className="absolute right-0 inset-y-0 px-4 text-sm font-medium" style={{ color: 'var(--accent)' }}>
          {shown ? 'Hide' : 'Show'}
        </button>
      </div>
    </div>
  );
};

export const authLink = 'section-link inline-flex items-center min-h-[44px]';

export default AuthPage;
