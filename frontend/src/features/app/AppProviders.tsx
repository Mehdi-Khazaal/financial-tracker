import React from 'react';
import UpdatePrompt from '../../components/UpdatePrompt';
import VerificationGate from '../../components/VerificationGate';
import { TabProvider } from '../../context/TabContext';
import { ToastProvider } from '../../context/ToastContext';
import { UIProvider, useUI } from '../../context/UIContext';
import { AuthProvider } from '../../context/AuthContext';
import { useOpenedOnce } from '../../hooks/useOpenedOnce';

const CommandPalette = React.lazy(() => import('../../components/CommandPalette'));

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
            <VerificationGate />
            {children}
          </UIProvider>
        </TabProvider>
      </ToastProvider>
    </AuthProvider>
  );
};
