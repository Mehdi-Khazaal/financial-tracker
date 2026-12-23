import React, { useContext } from 'react';
import { useLocation } from 'react-router-dom';
import { TabContext } from '../context/TabContext';
import { haptic } from '../utils/haptic';
import { CONTEXT_TABS } from './layout/routeLayout';

/**
 * A page's views, on a phone. In the page under its header and scrolling away
 * with it: it used to float above the dock, where the two bars together
 * covered the last rows of every page. Desktop draws its own in each header.
 */
const PageTabs: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { pathname } = useLocation();
  const { tabs, setRouteTab } = useContext(TabContext);
  const views = CONTEXT_TABS[pathname] ?? [];
  const active = tabs[pathname] ?? '';
  if (views.length === 0) return null;

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = views.length - 1;
    const to = { ArrowLeft: index === 0 ? last : index - 1, ArrowRight: index === last ? 0 : index + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setRouteTab(pathname, views[to].value);
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[to]?.focus();
  };

  return (
    <div className={`page-tabs md:hidden ${className}`} role="tablist" aria-label="Page views">
      {views.map((view, index) => {
        const selected = view.value === active;
        return (
          <button key={view.value} type="button" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
            className="page-tab" onKeyDown={event => onKeyDown(event, index)}
            onClick={() => { haptic(); setRouteTab(pathname, view.value); }}>
            {view.label}
          </button>
        );
      })}
    </div>
  );
};

export default PageTabs;
