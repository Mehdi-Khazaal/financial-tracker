import React from 'react';
// Not loaded on demand: it appears just after a deploy, when the old build's
// files, this one's chunk included, may already be gone.
import UpdatePrompt from '../../components/UpdatePrompt';
import { TabProvider } from '../../context/TabContext';
import { ToastProvider } from '../../context/ToastContext';
import { UIProvider, useUI } from '../../context/UIContext';
import { AuthProvider } from '../../context/AuthContext';
import { useOpenedOnce } from '../../hooks/useOpenedOnce';
import { VERIFICATION_REQUIRED_EVENT } from '../../utils/api';

const CommandPalette = React.lazy(() => import('../../components/CommandPalette'));
const VerificationGate = React.lazy(() => import('../../components/VerificationGate'));

/**
 * Loads a notice the first time its event fires. The event that loaded it is
 * the one it should answer, so it opens straight away; later ones reach the
 * notice's own listener.
 */
const OnEvent: React.FC<{ event: string; children: React.ReactNode }> = ({ event, children }) => {
  const [fired, setFired] = React.useState(false);
  React.useEffect(() => {
    const mark = () => setFired(true);
    window.addEventListener(event, mark);
    return () => window.removeEventListener(event, mark);
  }, [event]);
  return fired ? <React.Suspense fallback={null}>{children}</React.Suspense> : null;
};

/** Listens for ⌘K / Ctrl+K and loads the palette the first time it is asked for. */
const PaletteHost: React.FC = () => {
  const { paletteOpen, setPaletteOpen } = useUI();
  const opened = useOpenedOnce(paletteOpen);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      setPaletteOpen(!paletteOpen);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, setPaletteOpen]);
  return opened ? <React.Suspense fallback={null}><CommandPalette /></React.Suspense> : null;
};

type AppProvidersProps = {
  children: React.ReactNode;
};

export const AppProviders: React.FC<AppProvidersProps> = ({ children }) => {
  return (
    <AuthProvider>
      <ToastProvider>
        <TabProvider>
          <UIProvider>
            <PaletteHost />
            <UpdatePrompt />
            <OnEvent event={VERIFICATION_REQUIRED_EVENT}><VerificationGate defaultOpen /></OnEvent>
            {children}
          </UIProvider>
        </TabProvider>
      </ToastProvider>
    </AuthProvider>
  );
};
