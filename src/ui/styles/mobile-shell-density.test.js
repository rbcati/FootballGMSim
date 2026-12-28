/** @vitest-environment node */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./mobile-shell-density.css', import.meta.url), 'utf8');

describe('mobile shell density scope', () => {
  it('does not flatten the generic card primitive', () => {
    expect(css).not.toMatch(/(^|,)\s*\.card\s*(,|\{)/m);
    expect(css).not.toContain('.card::before');
    expect(css).toContain('.pfgm-density-surface .app-section-card');
  });

  it('does not mask document-level horizontal overflow', () => {
    const documentRule = css.match(/html,\s*\n\s*body\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(documentRule).not.toMatch(/overflow-x\s*:/);
    expect(css).toContain('.pfgm-density-surface .standings-tabs');
    expect(css).toContain('overflow-x: auto');
  });

  it('restores user-result and semantic tones after the dense primitive reset', () => {
    const resetIndex = css.indexOf('.pfgm-density-surface .app-game-center-card {');
    for (const selector of [
      '.pfgm-density-surface .app-game-center-user',
      '.pfgm-density-surface .app-section-card.variant-info',
      '.pfgm-density-surface .app-compact-insight.tone-warning',
      '.pfgm-density-surface .app-compact-insight.tone-danger',
      '.pfgm-density-surface .app-compact-insight.tone-ok',
    ]) {
      expect(css.indexOf(selector), selector).toBeGreaterThan(resetIndex);
    }
  });

  it('pins weekly dark surfaces to readable tokens independent of the app theme', () => {
    const leadersRule = css.match(/\.league-leaders-surface\s*\{([^}]*)\}/)?.[1] ?? '';
    const profileRule = css.match(/\.player-profile-shell\s*\{([^}]*)\}/)?.[1] ?? '';

    for (const rule of [leadersRule, profileRule]) {
      expect(rule).toContain('--text: #f4f7fb');
      expect(rule).toContain('--text-muted: rgba(244, 247, 251, .76)');
      expect(rule).toContain('--surface: var(--mobile-content-black)');
      expect(rule).toContain('--surface-elevated: var(--mobile-row-charcoal-alt)');
      expect(rule).toContain('--hairline: var(--mobile-divider)');
    }
    expect(css).toContain('.league-leaders-table :is(th, td) { color: var(--text); }');
  });
});

describe('light mode shell', () => {
  it('turns the shell light for a chosen and a system light theme, never for forced dark', () => {
    for (const scope of ['body.theme-light', ':root:not(.force-dark)']) {
      expect(css).toContain(`${scope} {\n`);
      expect(css).toContain(`${scope} .app-header .app-action-primary { color: #ffffff; }`);
    }
    expect(css.match(/--mobile-shell-navy: #ffffff;/g)).toHaveLength(2);
  });

  it('restates the dark shell values exactly where a surface stays dark', () => {
    const root = css.match(/:root \{([^}]*)\}/)[1];
    const pinned = css.slice(css.indexOf('restated where a surface stays dark')).match(/\{\s*\.app-shell--hq[^{]*\{([^}]*)\}/)[1];
    const tokens = (block) => Object.fromEntries([...block.matchAll(/(--mobile-[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.replace(/\b0\./g, '.')]));
    expect(tokens(pinned)).toEqual(tokens(root));
  });
});
