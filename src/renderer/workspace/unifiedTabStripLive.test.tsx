// @vitest-environment jsdom
// The strip is not keyed by project (TerminalWorkspace), so what it read for a tab (its tooltip's directory and branch)
// must be kept per project. Control-mode tab ids are `term:control:<$session>:<@window>`; tmux numbers both per SERVER,
// so a local project and a remote project (or two remote hosts) can each have `term:control:$0:@0`.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnifiedTabStrip } from './UnifiedTabStrip';
import type { StripTab } from './useUnifiedStrip';

afterEach(cleanup);
const ctl = (label: string): StripTab => ({
  key: { kind: 'terminal', backend: 'control', epoch: '$0', id: '@0' },
  id: 'term:control:$0:@0',
  label,
  type: 'terminal',
  backend: 'control',
  contextOnDemand: true,
});
const fns = { onSelect: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onCreate: vi.fn() };

describe('tooltip live read across a project switch', () => {
  it("project B never shows project A's directory and branch for a colliding control-mode tab id", async () => {
    const describeA = vi.fn().mockResolvedValue({ directory: '/projA/secret', branch: 'a-branch' });
    const { rerender } = render(<UnifiedTabStrip tabs={[ctl('A')]} activeId={null} {...fns} projectId="pA" onDescribeTab={describeA} />);
    await act(async () => {
      fireEvent.mouseEnter(screen.getAllByRole('tab')[0]!);
    });
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'A\n/projA/secret · branch a-branch');
    // The same component instance is reused for B, whose own read has not answered (it hangs).
    const describeB = vi.fn(() => new Promise<never>(() => {}));
    rerender(<UnifiedTabStrip tabs={[ctl('B')]} activeId={null} {...fns} projectId="pB" onDescribeTab={describeB} />);
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'B');
    await act(async () => {
      fireEvent.mouseEnter(screen.getAllByRole('tab')[0]!);
    });
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'B');
    // Back in A, its earlier read is gone with the switch (it is read again on hover, never shown stale).
    rerender(<UnifiedTabStrip tabs={[ctl('A')]} activeId={null} {...fns} projectId="pA" onDescribeTab={describeA} />);
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'A');
  });

  it('an answer that arrives after the switch is dropped, and a closed tab leaves no read for a later tab with its id', async () => {
    let answerA!: (c: { directory: string; branch: string }) => void;
    const describeA = vi.fn(() => new Promise<{ directory: string; branch: string }>((r) => (answerA = r)));
    const { rerender } = render(<UnifiedTabStrip tabs={[ctl('A')]} activeId={null} {...fns} projectId="pA" onDescribeTab={describeA} />);
    await act(async () => {
      fireEvent.mouseEnter(screen.getAllByRole('tab')[0]!);
    });
    rerender(<UnifiedTabStrip tabs={[ctl('B')]} activeId={null} {...fns} projectId="pB" onDescribeTab={vi.fn(() => new Promise<never>(() => {}))} />);
    await act(async () => {
      answerA({ directory: '/projA/late', branch: 'late' });
    });
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'B');
    // Same project: read, close the tab, a new tab gets the same id.
    const describeB = vi.fn().mockResolvedValue({ directory: '/projB/x', branch: 'bx' });
    rerender(<UnifiedTabStrip tabs={[ctl('B')]} activeId={null} {...fns} projectId="pB" onDescribeTab={describeB} />);
    await act(async () => {
      fireEvent.mouseEnter(screen.getAllByRole('tab')[0]!);
    });
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'B\n/projB/x · branch bx');
    rerender(<UnifiedTabStrip tabs={[]} activeId={null} {...fns} projectId="pB" onDescribeTab={describeB} />);
    rerender(<UnifiedTabStrip tabs={[ctl('B2')]} activeId={null} {...fns} projectId="pB" onDescribeTab={describeB} />);
    expect(screen.getAllByRole('tab')[0]).toHaveProperty('title', 'B2');
  });
});
