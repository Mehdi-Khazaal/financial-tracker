import fs from 'fs';
import path from 'path';

/**
 * The dock floats over the bottom of every page on a phone, and the page's own
 * bottom padding has to clear it. A reserve that stops matching the dock is
 * invisible in code review and very visible on a phone.
 *
 * Read from the stylesheet rather than the DOM: jsdom does not resolve nested
 * `calc()` over custom properties.
 */

const css = fs.readFileSync(path.join(__dirname, '../../index.css'), 'utf8');

const declaration = (name: string): string => {
  const match = css.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!match) throw new Error(`Missing custom property ${name}`);
  return match[1].trim();
};

describe('page bottom reserve clears the dock', () => {
  it('is worked out from the dock, the safe area and some room to spare', () => {
    const reserve = declaration('--mobile-dock-reserve');
    expect(reserve).toContain('--dock-height');
    expect(reserve).toContain('--safe-bottom');
    // Zero would leave the last row touching the dock.
    expect(reserve).toContain('16px');
  });

  it('applies to pages that scroll inside themselves too', () => {
    expect(css).toMatch(/\.mobile-dock-spacer[\s\S]{0,200}--mobile-dock-reserve/);
  });

  it('is the only bar over the bottom of a page', () => {
    // A second floating bar of page tabs covered the last rows; they sit in the page now.
    expect(css).not.toContain('mobile-context-tabs');
    expect(css).toMatch(/\.page-tabs \{[^}]*\}/);
    expect(css.match(/\.page-tabs \{[^}]*\}/)![0]).not.toContain('position');
  });
});
