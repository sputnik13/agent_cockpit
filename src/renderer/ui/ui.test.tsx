// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { createRef, useState } from 'react';
import { Button, IconButton } from './Button';
import { Select } from './Select';
import { Badge, StatusDot } from './Badge';
import { Panel, PanelHeader, PanelBody } from './Panel';
import { PanelFullscreenProvider } from './panelFullscreenContext';
import { StateBlock, Spinner } from './feedback';
import { Tabs } from './Tabs';
import { Dialog } from './Dialog';
import { Row } from './Row';

describe('UI primitives', () => {
  it('renders Button with role and respects disabled', () => {
    const { rerender } = render(<Button>Go</Button>);
    expect(screen.getByRole('button', { name: 'Go' })).toBeInTheDocument();
    rerender(
      <Button disabled variant="primary">
        Go
      </Button>,
    );
    expect(screen.getByRole('button', { name: 'Go' })).toBeDisabled();
  });

  it('renders Badge, StatusDot, Spinner, StateBlock', () => {
    render(
      <div>
        <Badge tone="added">A</Badge>
        <StatusDot tone="accent" />
        <Spinner />
        <StateBlock kind="empty" title="Nothing here" detail="pick a file" />
      </div>,
    );
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });

  it('renders Panel header/body composition', () => {
    render(
      <Panel>
        <PanelHeader title="Changes" actions={<Button size="sm">x</Button>} />
        <PanelBody>content</PanelBody>
      </Panel>,
    );
    expect(screen.getByText('Changes')).toBeInTheDocument();
    expect(screen.getByText('content')).toBeInTheDocument();
  });

  it('PanelHeader renders no maximize control outside a Dockview host (FA-2)', () => {
    render(<PanelHeader title="Changes" />);
    expect(screen.queryByRole('button', { name: /maximize panel|restore panel/i })).toBeNull();
  });

  it('PanelHeader shows a Maximize control and toggles via context (FA-2)', () => {
    const toggle = vi.fn();
    render(
      <PanelFullscreenProvider value={{ isMaximized: false, toggle }}>
        <PanelHeader title="Changes" />
      </PanelFullscreenProvider>,
    );
    const btn = screen.getByRole('button', { name: 'Maximize panel' });
    fireEvent.click(btn);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('PanelHeader reflects the maximized state as a Restore control (FA-2)', () => {
    render(
      <PanelFullscreenProvider value={{ isMaximized: true, toggle: () => {} }}>
        <PanelHeader title="Changes" actions={<Button size="sm">fa2-action</Button>} />
      </PanelFullscreenProvider>,
    );
    // Coexists with the panel's own actions (unique label avoids collision with
    // other tests — this file does not clean up the DOM between cases).
    expect(screen.getByRole('button', { name: 'fa2-action' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore panel' })).toBeInTheDocument();
  });

  it('Tabs (Radix) exposes tab roles + tabpanel and shows the default panel', () => {
    render(
      <Tabs
        tabs={[
          { value: 'a', label: 'Diff', content: <div>diff-body</div> },
          { value: 'b', label: 'Raw', content: <div>raw-body</div> },
        ]}
      />,
    );
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(screen.getByRole('tabpanel')).toBeInTheDocument();
    expect(screen.getByText('diff-body')).toBeInTheDocument();
  });

  it('Dialog (Radix) renders content with dialog role when open', () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <Dialog open={open} onOpenChange={setOpen} title="Remove project" description="local only">
          <div>body</div>
        </Dialog>
      );
    }
    render(<Harness />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Remove project')).toBeInTheDocument();
  });

  // Row regression coverage (D1, local_repo_explorer-row-context-menu-copy-
  // download-ynz8.3): Row was converted to forwardRef so it can be used
  // directly as a Radix `asChild` trigger target (see
  // src/renderer/files/rowMenu.test.tsx for the ContextMenu-integration
  // case). These two tests pin down that the conversion (a) actually
  // forwards a usable ref and (b) left every existing consumer-visible prop
  // behavior — active/prefix/suffix/interactive/onClick/className — intact.
  it('Row forwards its ref to the underlying div (D1)', () => {
    const ref = createRef<HTMLDivElement>();
    render(<Row ref={ref}>a row</Row>);
    expect(ref.current).toBeInstanceOf(HTMLDivElement);
    expect(ref.current?.textContent).toBe('a row');
  });

  it('Row keeps its existing prop behavior after the forwardRef conversion', () => {
    const onClick = vi.fn();
    render(
      <Row
        active
        prefix={<span>PRE</span>}
        suffix={<span>SUF</span>}
        className="extra-class"
        onClick={onClick}
      >
        row label
      </Row>,
    );
    const row = screen.getByText('row label').closest('div.extra-class') as HTMLElement;
    expect(row).toBeInTheDocument();
    expect(row.className).toContain('border-accent'); // active styling
    expect(screen.getByText('PRE')).toBeInTheDocument();
    expect(screen.getByText('SUF')).toBeInTheDocument();
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('Row defaults to interactive (cursor-pointer/hover) and can opt out', () => {
    const { rerender } = render(<Row data-testid="row">x</Row>);
    expect(screen.getByTestId('row').className).toContain('cursor-pointer');
    rerender(
      <Row data-testid="row" interactive={false}>
        x
      </Row>,
    );
    expect(screen.getByTestId('row').className).not.toContain('cursor-pointer');
  });

  // Foundations (docs/design/ui-ux-revamp.md): control heights 24/28/32, one
  // focus ring, text on an accent fill from its token, the three radii.
  it('Button sizes map to the three control heights and share the focus ring', () => {
    render(
      <div>
        <Button size="sm">h-sm</Button>
        <Button>h-md</Button>
        <Button size="lg">h-lg</Button>
      </div>,
    );
    const sm = screen.getByRole('button', { name: 'h-sm' });
    const md = screen.getByRole('button', { name: 'h-md' });
    const lg = screen.getByRole('button', { name: 'h-lg' });
    expect(sm.className).toContain('px-[8px]');
    expect(md.className).toContain('px-[12px]');
    expect(lg.className).toContain('px-[16px]');
    expect(sm.className).toContain('h-[24px]');
    expect(md.className).toContain('h-[28px]');
    expect(lg.className).toContain('h-[32px]');
    for (const b of [sm, md, lg]) {
      expect(b.className).toContain('focus-ring');
      expect(b.className).toContain('rounded');
    }
  });

  it('a primary Button draws its text in the on-accent token, not fixed white', () => {
    render(<Button variant="primary">on-accent</Button>);
    const b = screen.getByRole('button', { name: 'on-accent' });
    expect(b.className).toContain('text-on-accent');
    expect(b.className).not.toContain('text-white');
  });

  it('IconButton is square at each control height and named by its label', () => {
    render(
      <div>
        <IconButton label="sq-sm" size="sm">
          <svg />
        </IconButton>
        <IconButton label="sq-md">
          <svg />
        </IconButton>
        <IconButton label="sq-lg" size="lg">
          <svg />
        </IconButton>
      </div>,
    );
    // Square: a fixed width and no horizontal padding class that could compete with it (a
    // `px-0` override lost to `px-[16px]` in CSS order and left the large one 32px wide plus
    // padding).
    for (const [name, h, w] of [
      ['sq-sm', 'h-[24px]', 'w-[24px]'],
      ['sq-md', 'h-[28px]', 'w-[28px]'],
      ['sq-lg', 'h-[32px]', 'w-[32px]'],
    ] as const) {
      const classes = screen.getByRole('button', { name }).className.split(/\s+/);
      expect(classes).toContain(h);
      expect(classes).toContain(w);
      expect(classes.filter((c) => /^px-/.test(c)), name).toEqual([]);
    }
    expect(screen.getByRole('button', { name: 'sq-md' })).toHaveAttribute('title', 'sq-md');
  });

  it('an accent Badge writes its word in the foreground colour on the accent wash', () => {
    render(<Badge tone="accent">badge-accent</Badge>);
    const b = screen.getByText('badge-accent');
    expect(b.className).toContain('bg-accent/12');
    expect(b.className).toContain('text-fg');
    expect(b.className).not.toContain('text-accent');
  });

  it('Badge uses the chip radius and a 12% role wash', () => {
    render(<Badge tone="warn">badge-warn</Badge>);
    const b = screen.getByText('badge-warn');
    expect(b.className).toContain('rounded-sm');
    expect(b.className).toContain('bg-warn/12');
    expect(b.className).toContain('text-[10px]');
  });

  it('Dialog draws its backdrop in the scrim token and its title at 15px strong', () => {
    render(<Dialog open onOpenChange={() => {}} title="scrim-title" />);
    const title = screen.getByText('scrim-title');
    expect(title.className).toContain('text-[15px]');
    expect(title.className).toContain('text-fg-strong');
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('elevation-dialog');
    expect(document.querySelector('.bg-scrim')).not.toBeNull();
  });

  it('Select draws a control-edge border and an icon chevron (no text glyph)', () => {
    render(
      <Select
        aria-label="sel-chevron"
        value="a"
        onValueChange={() => {}}
        options={[{ value: 'a', label: 'Alpha' }]}
      />,
    );
    const trigger = screen.getByRole('combobox', { name: 'sel-chevron' });
    expect(trigger.className).toContain('border-control-edge');
    expect(trigger.className).toContain('focus-ring');
    expect(trigger.querySelector('svg[aria-hidden]')).not.toBeNull();
    expect(trigger.textContent).not.toContain('▾');
  });

  it('Select shows its label inside the control, before the value, keeping its accessible name', () => {
    render(
      <Select
        aria-label="Compare with"
        label="Compare with"
        value="head"
        onValueChange={() => {}}
        options={[{ value: 'head', label: 'HEAD' }]}
      />,
    );
    const trigger = screen.getByRole('combobox', { name: 'Compare with' });
    expect(trigger.textContent).toBe('Compare withHEAD');
    expect(trigger.querySelector('.text-dim')?.textContent).toBe('Compare with');
  });

  it('PanelFullscreenButton shows an icon, not a text glyph', () => {
    render(
      <PanelFullscreenProvider value={{ isMaximized: false, toggle: () => {} }}>
        <PanelHeader title="icon-header" />
      </PanelFullscreenProvider>,
    );
    const btn = screen.getAllByRole('button', { name: 'Maximize panel' }).at(-1)!;
    expect(btn.querySelector('svg')).not.toBeNull();
    expect(btn.textContent).toBe('');
  });
});

