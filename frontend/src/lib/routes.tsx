import React from 'react';
import Dashboard from '../pages/Dashboard';
import { useAuth } from '../context/AuthContext';
import { ConnectionScreen, FullScreenLoader } from '../features/auth/RequireAuth';

/**
 * What loads immediately, and what waits until it is asked for.
 *
 * Everything used to arrive in one bundle, so opening the login screen
 * downloaded the assistant, the portfolio and the whole transaction ledger
 * first. The dashboard at `/` stays eager because it is where people arrive;
 * signing in happens once in a long while on a given device. Making the dashboard
 * lazy would put a spinner in front of the most-visited screen in the app to
 * save bytes on a page most sessions load anyway.
 *
 * The rest split out. `AnalyticsTab` is split separately inside the dashboard
 * — it owns the charting library, which is the single largest dependency here
 * and is not needed until someone opens that tab.
 *
 * `React.lazy` needs a default export, which every page here has.
 */
const AccountsPage = React.lazy(() => import('../pages/AccountsPage'));
const Assistant = React.lazy(() => import('../pages/Assistant'));
const ForgotPassword = React.lazy(() => import('../pages/ForgotPassword'));
const Login = React.lazy(() => import('../pages/Login'));
const OAuthCallback = React.lazy(() => import('../pages/OAuthCallback'));
const PortfolioPage = React.lazy(() => import('../pages/PortfolioPage'));
const RecurringPage = React.lazy(() => import('../pages/RecurringPage'));
const ResetPassword = React.lazy(() => import('../pages/ResetPassword'));
const Signup = React.lazy(() => import('../pages/Signup'));
const Settings = React.lazy(() => import('../pages/Settings'));
const Transactions = React.lazy(() => import('../pages/Transactions'));
const CollectionPage = React.lazy(() => import('../pages/CollectionPage'));
const InvestmentPage = React.lazy(() => import('../pages/InvestmentPage'));
const YearPage = React.lazy(() => import('../pages/YearPage'));
const TaxFolderPage = React.lazy(() => import('../pages/TaxFolderPage'));
const VerifyEmail = React.lazy(() => import('../pages/VerifyEmail'));
const Landing = React.lazy(() => import('../pages/Landing'));
const Privacy = React.lazy(() => import('../pages/Privacy'));
const Terms = React.lazy(() => import('../pages/Terms'));

/**
 * `/` is two pages: the dashboard for someone signed in, the public landing
 * page for everyone else. Deciding here — rather than redirecting a visitor
 * to `/login` — is what makes the root URL shareable.
 */
const HomeRoute: React.FC = () => {
  const { user, loading, connection } = useAuth();
  if (loading) return <FullScreenLoader />;
  if (!user && connection === 'unreachable') return <ConnectionScreen />;
  return user ? <Dashboard key={user.id} /> : <Landing />;
};

export type AppRouteDefinition = {
  path: string;
  element: React.ReactElement;
  requiresAuth?: boolean;
};

export type LegacyRedirectDefinition = {
  from: string;
  to: string;
};

export const APP_ROUTES: AppRouteDefinition[] = [
  { path: '/login', element: <Login /> },
  { path: '/signup', element: <Signup /> },
  { path: '/forgot-password', element: <ForgotPassword /> },
  { path: '/reset-password', element: <ResetPassword /> },
  { path: '/verify-email', element: <VerifyEmail /> },
  { path: '/oauth-callback', element: <OAuthCallback /> },
  { path: '/privacy', element: <Privacy /> },
  { path: '/terms', element: <Terms /> },
  { path: '/', element: <HomeRoute /> },
  { path: '/accounts', element: <AccountsPage />, requiresAuth: true },
  { path: '/transactions', element: <Transactions />, requiresAuth: true },
  { path: '/collections/:id', element: <CollectionPage />, requiresAuth: true },
  { path: '/investments/:id', element: <InvestmentPage />, requiresAuth: true },
  { path: '/year/:year', element: <YearPage />, requiresAuth: true },
  { path: '/year/:year/taxes', element: <TaxFolderPage />, requiresAuth: true },
  { path: '/recurring', element: <RecurringPage />, requiresAuth: true },
  { path: '/portfolio', element: <PortfolioPage />, requiresAuth: true },
  { path: '/assistant', element: <Assistant />, requiresAuth: true },
  { path: '/settings', element: <Settings />, requiresAuth: true },
];

export const LEGACY_REDIRECTS: LegacyRedirectDefinition[] = [
  { from: '/wallet', to: '/accounts' },
  { from: '/cards', to: '/accounts' },
  { from: '/loans', to: '/accounts' },
  { from: '/investments', to: '/portfolio' },
  { from: '/assets', to: '/portfolio' },
  { from: '/savings', to: '/portfolio' },
  { from: '/analytics', to: '/' },
];
