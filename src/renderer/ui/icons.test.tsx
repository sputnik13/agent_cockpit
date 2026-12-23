// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import * as icons from './icons';
import type { IconProps } from './icons';

const iconComponents = Object.entries(icons).filter(([name]) => name.endsWith('Icon')) as Array<
  [string, (p: IconProps) => JSX.Element]
>;

describe('shared icon set', () => {
  it('has the glyphs that replace emoji and text glyph buttons', () => {
    for (const name of [
      'ChevronDownIcon',
      'ChevronUpIcon',
      'PlusIcon',
      'MinusIcon',
      'RefreshIcon',
      'MaximizeIcon',
      'RestoreIcon',
      'FitIcon',
      'FolderIcon',
      'LogsIcon',
      'SettingsIcon',
      'StarIcon',
      'CloseIcon',
      'CheckIcon',
    ]) {
      expect(icons, name).toHaveProperty(name);
    }
  });

  it.each(iconComponents)('%s is a decorative 16px-grid stroke icon', (_name, Icon) => {
    const { container } = render(<Icon />);
    const svg = container.querySelector('svg')!;
    expect(svg).not.toBeNull();
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(svg.getAttribute('stroke')).toBe('currentColor');
  });

  it('sizes from the size prop', () => {
    const { container } = render(<icons.PlusIcon size={12} />);
    expect(container.querySelector('svg')!.getAttribute('width')).toBe('12');
  });

  it('StarIcon fills only when filled', () => {
    const { container, rerender } = render(<icons.StarIcon />);
    expect(container.querySelector('path')!.getAttribute('fill')).toBe('none');
    rerender(<icons.StarIcon filled />);
    expect(container.querySelector('path')!.getAttribute('fill')).toBe('currentColor');
  });
});
