import React, { useState, useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import TopBar from './TopBar';
import { useUI } from '../context/UIContext';
import { haptic } from '../utils/haptic';
import LogoMark from './LogoMark';

const isTextEntry = (element: Element | null): boolean => {
  if (!element) return false;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  if (element instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']
      .includes(element.type);
  }
  return element instanceof HTMLElement && element.isContentEditable;
};

const navItems = [
  {
    path: '/',
    label: 'Dashboard',
    icon: 'M3 4a1 1 0 011-1h4a1 1 0 011 1v5a1 1 0 01-1 1H4a1 1 0 01-1-1V4zM3 13a1 1 0 011-1h4a1 1 0 011 1v3a1 1 0 01-1 1H4a1 1 0 01-1-1v-3zM11 4a1 1 0 011-1h4a1 1 0 011 1v3a1 1 0 01-1 1h-4a1 1 0 01-1-1V4zM11 11a1 1 0 011-1h4a1 1 0 011 1v5a1 1 0 01-1 1h-4a1 1 0 01-1-1v-5z',
    matchPaths: ['/', '/analytics'],
    // A year's page is reached from Analytics.
    matchPrefixes: ['/year/'],
  },
  {
    path: '/transactions',
    label: 'Transactions',
    icon: 'M8 5a1 1 0 100 2h5.586l-1.293 1.293a1 1 0 001.414 1.414l3-3a1 1 0 000-1.414l-3-3a1 1 0 10-1.414 1.414L13.586 5H8zM12 15a1 1 0 100-2H6.414l1.293-1.293a1 1 0 10-1.414-1.414l-3 3a1 1 0 000 1.414l3 3a1 1 0 001.414-1.414L6.414 15H12z',
    matchPaths: ['/transactions', '/recurring'],
    // A collection's page belongs to Transactions.
    matchPrefixes: ['/collections/'],
  },
  {
    path: '/accounts',
    label: 'Accounts',
    icon: 'M4 4a2 2 0 00-2 2v1h16V6a2 2 0 00-2-2H4zM18 9H2v5a2 2 0 002 2h12a2 2 0 002-2V9zM4 13a1 1 0 011-1h1a1 1 0 110 2H5a1 1 0 01-1-1zm5-1a1 1 0 100 2h1a1 1 0 100-2H9z',
    matchPaths: ['/accounts', '/wallet', '/cards', '/loans'],
  },
  {
    path: '/portfolio',
    label: 'Portfolio',
    icon: 'M2 11a1 1 0 011-1h2a1 1 0 011 1v5a1 1 0 01-1 1H3a1 1 0 01-1-1v-5zM8 7a1 1 0 011-1h2a1 1 0 011 1v9a1 1 0 01-1 1H9a1 1 0 01-1-1V7zM14 4a1 1 0 011-1h2a1 1 0 011 1v12a1 1 0 01-1 1h-2a1 1 0 01-1-1V4z',
    matchPaths: ['/portfolio', '/investments', '/assets', '/savings'],
    // An investment account's page (a Roth IRA) belongs to Portfolio.
    matchPrefixes: ['/investments/'],
  },
  {
    path: '/assistant',
    label: 'Fin',
    icon: 'M10 2.5l.9 3.1a4.4 4.4 0 002.9 2.9l3.2.9-3.2.9a4.4 4.4 0 00-2.9 2.9l-.9 3.3-.9-3.3a4.4 4.4 0 00-2.9-2.9L3 9.4l3.2-.9a4.4 4.4 0 002.9-2.9L10 2.5zM15.5 13l.4 1.2a1.9 1.9 0 001.2 1.2l1.2.4-1.2.4a1.9 1.9 0 00-1.2 1.2l-.4 1.2-.4-1.2a1.9 1.9 0 00-1.2-1.2l-1.2-.4 1.2-.4a1.9 1.9 0 001.2-1.2l.4-1.2z',
    matchPaths: ['/assistant'],
  },
];

const COLLAPSE_KEY = 'nav_collapsed';

const Navigation: React.FC = () => {
  const location = useLocation();
  const { setPaletteOpen } = useUI();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSE_KEY) === '1');

  const isActive = (item: typeof navItems[0]) =>
    item.matchPaths.includes(location.pathname)
    || (item.matchPrefixes ?? []).some(prefix => location.pathname.startsWith(prefix));

  const activeDockIndex = navItems.findIndex(item => isActive(item));

  useEffect(() => {
    document.body.classList.toggle('nav-collapsed', collapsed);
  }, [collapsed]);

  useEffect(() => {
    if (localStorage.getItem(COLLAPSE_KEY) === '1') {
      document.body.classList.add('nav-collapsed');
    }
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    let focusFrame = 0;

    const syncViewport = () => {
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const keyboardInset = Math.max(
        0,
        window.innerHeight - viewportHeight - (viewport?.offsetTop ?? 0),
      );
      const textEntryActive = isTextEntry(document.activeElement);

      document.documentElement.style.setProperty('--visual-viewport-height', `${viewportHeight}px`);
      document.documentElement.style.setProperty('--visual-viewport-top', `${viewport?.offsetTop ?? 0}px`);
      document.documentElement.style.setProperty('--keyboard-inset', `${keyboardInset}px`);
      document.body.classList.toggle('mobile-text-entry', textEntryActive);
      document.body.classList.toggle('mobile-keyboard-open', textEntryActive && keyboardInset > 80);
    };

    const deferViewportSync = () => {
      window.cancelAnimationFrame(focusFrame);
      focusFrame = window.requestAnimationFrame(syncViewport);
    };

    syncViewport();
    window.addEventListener('resize', syncViewport);
    document.addEventListener('focusin', deferViewportSync);
    document.addEventListener('focusout', deferViewportSync);
    viewport?.addEventListener('resize', syncViewport);
    viewport?.addEventListener('scroll', syncViewport);

    return () => {
      window.cancelAnimationFrame(focusFrame);
      window.removeEventListener('resize', syncViewport);
      document.removeEventListener('focusin', deferViewportSync);
      document.removeEventListener('focusout', deferViewportSync);
      viewport?.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('scroll', syncViewport);
      document.body.classList.remove('mobile-text-entry', 'mobile-keyboard-open');
      document.documentElement.style.removeProperty('--keyboard-inset');
      document.documentElement.style.removeProperty('--visual-viewport-height');
      document.documentElement.style.removeProperty('--visual-viewport-top');
    };
  }, []);

  const toggleCollapse = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
  };

  return (
    <>
      <TopBar />

      {/* ── Desktop sidebar ─────────────────────────────────────────── */}
      <aside
        className="nav-sidebar hidden md:flex flex-col fixed inset-y-0 left-0 z-40 transition-all duration-300"
        style={{
          width: collapsed ? '64px' : '240px',
          backgroundColor: 'var(--bg)',
          borderRight: '1px solid var(--line)',
          paddingTop: 'env(safe-area-inset-top, 0px)',
          paddingBottom: 'env(safe-area-inset-bottom, 0px)',
          paddingLeft: 'env(safe-area-inset-left, 0px)',
        }}>

        {/* Logo + collapse */}
        <div className="flex items-center h-16 px-4 shrink-0" style={{ borderBottom: '1px solid var(--line)' }}>
          <LogoMark size={28} title={collapsed ? 'Fintrack' : undefined} />
          {!collapsed && (
            <>
              <span className="nav-logo-text font-semibold text-sm ml-3 flex-1 whitespace-nowrap" style={{ color: 'var(--fg)', letterSpacing: '-0.01em' }}>Fintrack</span>
              <button
                onClick={toggleCollapse}
                aria-label="Collapse sidebar"
                className="nav-collapse-button flex items-center justify-center rounded-md transition-colors"
                style={{ color: 'var(--dim)' }}
                onMouseEnter={e => (e.currentTarget.style.color = 'var(--muted)')}
                onMouseLeave={e => (e.currentTarget.style.color = 'var(--dim)')}
                title="Collapse sidebar">
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                  <path fillRule="evenodd" d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" clipRule="evenodd" />
                </svg>
              </button>
            </>
          )}
        </div>

        {/* Search / command palette trigger */}
        <div className="px-2 pt-3">
          <button
            onClick={() => setPaletteOpen(true)}
            aria-label="Search and commands"
            title="Search & commands (Ctrl+K)"
            className={`nav-item flex items-center gap-3 py-2.5 rounded-md text-sm w-full ${collapsed ? 'justify-center px-2' : 'px-3'}`}>
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.5}
              strokeLinecap="round" className="w-[18px] h-[18px] shrink-0">
              <path d="M13.5 13.5L17 17M9 14.5a5.5 5.5 0 110-11 5.5 5.5 0 010 11z" />
            </svg>
            {!collapsed && (
              <>
                <span className="nav-label flex-1 text-left whitespace-nowrap text-sm font-medium">Search</span>
                <span className="nav-cmdk-hint font-mono text-[10px] px-1.5 py-0.5 rounded"
                  style={{ color: 'var(--dim)', border: '1px solid var(--line)' }}>⌘K</span>
              </>
            )}
          </button>
        </div>

        {/* Nav links */}
        <nav className="flex-1 px-2 py-2 space-y-0.5 overflow-y-auto overflow-x-hidden">
          {navItems.map(item => {
            const active = isActive(item);
            return (
              <Link key={item.path} to={item.path}
                aria-current={active ? 'page' : undefined}
                title={collapsed ? item.label : undefined}
                className={`nav-item flex items-center gap-3 py-2.5 rounded-md text-sm ${active ? 'nav-item-active' : ''} ${collapsed ? 'justify-center px-2' : 'px-3'}`}>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.5}
                  className="w-[18px] h-[18px] shrink-0 transition-colors"
                  style={{ color: active ? 'var(--accent)' : 'inherit' }}>
                  <path d={item.icon} />
                </svg>
                {!collapsed && (
                  <span className="nav-label flex-1 whitespace-nowrap text-sm font-medium transition-all">{item.label}</span>
                )}
              </Link>
            );
          })}
        </nav>

        {/* Expand button when collapsed */}
        {collapsed && (
          <div className="p-2 shrink-0" style={{ borderTop: '1px solid var(--line)' }}>
            <button
              onClick={toggleCollapse}
              aria-label="Expand sidebar"
              className="nav-collapse-button w-full flex items-center justify-center rounded-md transition-colors"
              style={{ color: 'var(--dim)' }}
              title="Expand sidebar">
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                <path fillRule="evenodd" d="M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z" clipRule="evenodd" />
              </svg>
            </button>
          </div>
        )}
      </aside>

      {/* ── Mobile bottom nav ────────────────────────────────────────── */}
      <nav className="mobile-dock md:hidden fixed inset-x-0" aria-label="Primary navigation">
        <div
          className="mobile-dock-shell mx-auto flex items-center justify-between"
          data-dock-active-index={activeDockIndex}>
          {navItems.map(item => {
            const active = isActive(item);
            return (
              <Link key={item.path} to={item.path}
                onClick={haptic}
                aria-current={active ? 'page' : undefined}
                aria-label={item.label}
                className={`bottom-nav-item flex flex-col items-center justify-center gap-1 ${active ? 'bn-active' : ''}`}
                style={{ color: active ? 'var(--accent)' : 'var(--dim)' }}>
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={active ? 2 : 1.5} className="w-5 h-5 relative">
                  <path d={item.icon} />
                </svg>
                <span className="text-[11px] font-medium leading-none relative whitespace-nowrap">{item.label}</span>
              </Link>
            );
          })}
        </div>
      </nav>
    </>
  );
};

export default Navigation;
