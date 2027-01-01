/** @vitest-environment node */
/**
 * PR L2a-1 — theme colour tokens are real colours, and the surfaces that use
 * them are readable in light and dark mode.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name) => readFileSync(new URL(`../../src/ui/styles/${name}.css`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const style = read('style');
const hub = read('hub');
const components = read('components');

/** Every declaration block whose selector text contains `selector`. */
const blocks = (css, selector) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => sel.includes(selector)).map(([, , body]) => body);
const token = (body, name) => body.match(new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`))?.[1].trim();

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (hex) => {
  const [r, g, b] = rgb(hex).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

const TOKENS = ['--accent', '--danger', '--success'];
const root = blocks(style, ':root').find((body) => token(body, '--bg'));
const light = blocks(style, 'body.theme-light').find((body) => token(body, '--bg'));
const fills = blocks(style, '.btn.primary').find((body) => token(body, '--success'));

describe('colour tokens', () => {
  it('no stylesheet rule points a token at itself', () => {
    for (const css of [style, hub, components]) expect(css).not.toMatch(/(--[\w-]+):\s*var\(\1\)/);
  });

  it.each(TOKENS)('%s is a literal hex in :root, in chosen light mode and on filled controls', (name) => {
    for (const body of [root, light, fills]) expect(token(body, name)).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it.each(TOKENS)('%s reads as text: on dark surfaces in dark mode, on white in light mode', (name) => {
    expect(contrast(token(root, name), '#161b22')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(light, name), '#ffffff')).toBeGreaterThanOrEqual(4.5);
  });

  it.each(TOKENS)('a white label on a %s fill is at least 4.5:1', (name) => {
    expect(contrast('#ffffff', token(fills, name))).toBeGreaterThanOrEqual(4.5);
  });

  it('system light uses the same red and green as chosen light', () => {
    const system = blocks(style, ':root:not(.force-dark)').find((body) => token(body, '--error-text'));
    for (const name of ['--danger', '--success']) expect(token(system, name)).toBe(token(light, name));
  });

  it('the filled-control rule reaches Submit Offer (.btn-primary) and Extend (inline success fill)', () => {
    const selector = [...style.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, , body]) => body === fills)[1];
    expect(selector).toContain('.btn-primary,');
    expect(selector).toContain('button[style*="background: var(--success);"]');
  });
});

describe('scoreboard card', () => {
  it.each(['body.theme-light .matchup-card', ':root:not(.force-dark) .matchup-card'])('%s keeps light text on the dark card', (selector) => {
    const body = blocks(hub, selector)[0];
    for (const name of ['--text', '--accent', '--success']) {
      expect(contrast(token(body, name), '#1a1f26'), name).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('shared range slider and Game Book modal', () => {
  it('styles the track and thumb for both browser engines from theme tokens', () => {
    for (const part of ['-webkit-slider-runnable-track', '-moz-range-track']) {
      expect(token(blocks(components, `.app-range-slider::${part}`)[0], 'background')).toContain('var(--text)');
    }
    for (const part of ['-webkit-slider-thumb', '-moz-range-thumb']) {
      const thumb = blocks(components, `.app-range-slider::${part}`)[0];
      expect(token(thumb, 'border')).toContain('var(--text)');
      expect(token(thumb, 'background')).toContain('--range-color');
    }
  });

  it('pins the Game Book over the page with an opaque panel', () => {
    const [overlay] = blocks(components, '.player-profile-modal');
    expect(overlay).toMatch(/position: fixed/);
    expect(overlay).toMatch(/inset: 0/);
    // Above the header and bottom navigation (1100), below the quick view (1200).
    expect(Number(token(overlay, 'z-index'))).toBeGreaterThan(1100);
    expect(Number(token(overlay, 'z-index'))).toBeLessThan(1200);
    expect(token(blocks(components, '.player-profile-modal-content')[0], 'background')).toBe('var(--bg)');
  });
});
