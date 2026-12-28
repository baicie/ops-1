import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const theme = readFileSync(join(__dirname, 'zeus/button.css'), 'utf8');

describe('Zeus button paint', () => {
  it('sets a tokenized border and surface on the native control', () => {
    expect(theme).toContain('border: 1px solid var(--ow-border-strong)');
    expect(theme).toContain('background: var(--ow-surface)');
    expect(theme).toContain('outline: 2px solid var(--ow-focus)');
  });

  it('keeps variant-specific paint scoped to the shared control', () => {
    for (const [variant, background] of Object.entries({
      ghost: 'transparent',
      secondary: 'var(--ow-surface-2)',
      primary: 'var(--ow-accent)',
      danger: 'var(--ow-danger-solid)',
    })) {
      expect(theme).toContain('.ow-zeus-button[data-variant="' + variant + '"] > button { background: ' + background + ';');
    }
  });
});
