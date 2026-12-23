import React from 'react';
import { AppShell, PageLayout } from '../components/layout/AppShell';
import { useSettingsModel } from '../features/settings/useSettingsModel';
import { useIsDesktop } from '../features/settings/hooks/useIsDesktop';
import {
  SettingsBackButton,
  SettingsRail,
  SettingsSectionList,
} from '../features/settings/components/SettingsNav';
import PlaidLinkLauncher from '../features/settings/components/PlaidLinkLauncher';
import AccountSection from '../features/settings/sections/AccountSection';
import PasswordSection from '../features/settings/sections/PasswordSection';
import TwoFactorSection from '../features/settings/sections/TwoFactorSection';
import DevicesSection from '../features/settings/sections/DevicesSection';
import DataSection from '../features/settings/sections/DataSection';
import NotificationsSection from '../features/settings/sections/NotificationsSection';
import AppearanceSection from '../features/settings/sections/AppearanceSection';
import AutomationSection from '../features/settings/sections/AutomationSection';
import FinSection from '../features/settings/sections/FinSection';
import HelpSection from '../features/settings/sections/HelpSection';
import CategoriesSection from '../features/settings/sections/CategoriesSection';
import RulesSection from '../features/settings/sections/RulesSection';
import ConnectionsSection from '../features/settings/sections/ConnectionsSection';
import AdminSection from '../features/settings/sections/AdminSection';
import { SECTION_DEFINITIONS, type SettingsSection } from '../features/settings/types';

/**
 * Settings — a control centre, not a scroll.
 *
 * It orchestrates and nothing else: `useSettingsModel` owns the data and the
 * section state, and each section owns its own markup.
 *
 * The two layouts share one piece of state rather than duplicating it. Mobile
 * treats "no section chosen" as the list; desktop substitutes the default so
 * the content pane is never blank. Only one layout is rendered at a time —
 * see `useIsDesktop` for why that is a media query rather than a CSS toggle.
 */

const Settings: React.FC = () => {
  const model = useSettingsModel();
  const isDesktop = useIsDesktop();

  const renderSection = (section: SettingsSection) => {
    switch (section) {
      case 'account':
        return (
          <AccountSection
            username={model.username}
            email={model.email}
            onSignOut={model.signOut}
          />
        );
      case 'security':
        return <div className="space-y-6"><PasswordSection /><TwoFactorSection /><DevicesSection /></div>;
      case 'data':
        return <DataSection />;
      case 'notifications':
        return <NotificationsSection push={model.push} automation={model.automation} />;
      case 'appearance':
        return <AppearanceSection />;
      case 'fin':
        return <FinSection />;
      case 'help':
        return <HelpSection />;
      case 'categories':
        return <CategoriesSection categories={model.categories} />;
      case 'rules':
        return (
          <div className="space-y-6">
            <RulesSection
              rules={model.rules}
              categories={model.categories}
              initialDraft={model.ruleDraft}
              onDraftConsumed={model.clearRuleDraft}
            />
            <AutomationSection automation={model.automation} />
          </div>
        );
      case 'connections':
        return <ConnectionsSection connections={model.connections} />;
      case 'admin':
        // Belt and braces: the rail never offers this to a non-admin and
        // `resolvedSection` cannot return it, but the switch should not be the
        // only thing standing between a non-admin and admin markup.
        return model.isAdmin ? <AdminSection admin={model.admin} usage={model.usage} /> : null;
      default:
        return null;
    }
  };

  return (
    <AppShell>
      <PageLayout>
        <div className="page-flat settings-page px-4 md:px-6 pt-6 md:pt-8 pb-10 fade-in">
          {isDesktop ? (
            <>
              <div className="product-page-header topbar-safe">
                <h1 className="product-page-title">Settings</h1>
              </div>
              <div className="settings-shell mt-6">
                <aside className="settings-shell__nav">
                  <SettingsRail
                    sections={model.sections}
                    active={model.resolvedSection}
                    onSelect={model.selectSection}
                  />
                </aside>
                <div className="settings-shell__content">
                  {renderSection(model.resolvedSection)}
                </div>
              </div>
            </>
          ) : model.activeSection === null ? (
            <>
              <div className="product-page-header topbar-safe">
                <h1 className="product-page-title">Settings</h1>
              </div>
              <div className="mt-4">
                <SettingsSectionList
                  sections={model.sections}
                  active={model.activeSection}
                  onSelect={model.selectSection}
                  summaries={model.summaries}
                />
              </div>
            </>
          ) : (
            <>
              <div className="topbar-safe">
                <SettingsBackButton onBack={model.clearSection} />
              </div>
              <h1 className="product-page-title mt-2 mb-4">
                {SECTION_DEFINITIONS.find(section => section.id === model.resolvedSection)?.label}
              </h1>
              {renderSection(model.resolvedSection)}
            </>
          )}
        </div>
      </PageLayout>

      {/* Mounted only while a Link flow is open, in either mode. Loading
          `usePlaidLink` at page mount pulls Plaid's CDN script and a persistent
          preload iframe, which breaks PWA rendering on iOS/Android — see
          PlaidLinkLauncher.

          The success branch differs by mode and must not be unified: a new
          connection exchanges its public token, a repair must not, because
          update mode reuses the existing Item and its access token. */}
      {model.connections.linkFlow && (
        <PlaidLinkLauncher
          mode={model.connections.linkFlow.mode}
          itemId={model.connections.linkFlow.itemId}
          onSuccess={(publicToken, metadata) => {
            const flow = model.connections.linkFlow;
            if (flow?.mode === 'update' && flow.itemId != null) {
              void model.connections.onRepaired(flow.itemId);
              return;
            }
            void model.connections.onConnected(publicToken, metadata?.institution?.name);
          }}
          onExit={model.connections.onConnectCancelled}
          onError={model.connections.onConnectError}
        />
      )}
    </AppShell>
  );
};

export default Settings;
