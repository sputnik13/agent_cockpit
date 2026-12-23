// @vitest-environment jsdom
/**
 * What the Codex adapter's review, turn diff and reasoning-summary events look like in the pane: the generic
 * transcript rows and the generic setting picker, with no Codex-specific renderer code.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { selectSubagents } from '@shared/agent/subagents';
import type { AgentEvent, AgentSetting } from '@shared/agent/types';

vi.hoisted(() => {
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = { events: { onTmux: () => () => {}, onAgent: () => () => {} } };
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

import { Transcript } from './Transcript';
import { SettingPicker } from './SessionPickers';

afterEach(cleanup);

function renderEvents(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => {
    view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event });
  });
  return render(<Transcript entries={view.entries} omitted={0} links={{ subagents: selectSubagents(view), shown: null, onOpen: () => {} }} />);
}

describe('Codex review and turn diff in the transcript', () => {
  it("shows a review as steps naming what is reviewed and its end, then codex's message as prose", async () => {
    const view = renderEvents([
      { type: 'user', text: '/review base main' },
      { type: 'item', item: { id: 'e', kind: 'tool', title: "Code review: changes against 'main'", status: 'completed' } },
      { type: 'item', item: { id: 'x', kind: 'tool', title: 'Code review finished', status: 'completed', output: '**P1** off by one' } },
      { type: 'item', item: { id: 'm', kind: 'message', title: '', status: 'completed', output: '**P1** off by one' } },
    ]);
    expect(view.container.querySelector('[data-agent-item="e"]')).toHaveTextContent("Code review: changes against 'main'");
    // The review's own text stays plain text in the step's detail.
    const step = view.container.querySelector('[data-agent-item="x"]')!;
    expect(step.querySelector('pre')!.textContent).toBe('**P1** off by one');
    const findings = view.container.querySelector('[data-agent-item="m"][data-agent-kind="message"]')!;
    // Assistant text: the sanitizing Markdown renderer.
    await vi.waitFor(() => expect(findings.querySelector('strong')).toHaveTextContent('P1'));
  });

  it("shows the turn's diff as one file-change row with its files and the diff as plain text", () => {
    const diff = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-<b>old</b>\n+new';
    const view = renderEvents([
      {
        type: 'item',
        item: {
          id: 'turn-diff:U',
          kind: 'file-change',
          title: 'Changed in this turn: +1 -1',
          status: 'completed',
          paths: ['a.ts', 'b.md'],
          output: diff,
          meta: { turnDiff: true, files: 2, added: 1, removed: 1 },
        },
      },
    ]);
    const row = view.container.querySelector('[data-agent-item="turn-diff:U"]')!;
    // One "2 files": the row's own count.
    expect(row).toHaveTextContent('Changed in this turn: +1 -1');
    expect(row.textContent!.match(/2 files/g)).toHaveLength(1);
    fireEvent.click(within(row as HTMLElement).getByRole('button'));
    const detail = row.querySelector('[data-agent-detail]')!;
    expect(detail).toHaveTextContent('a.ts');
    expect(detail.querySelector('pre')!.textContent).toBe(diff);
    expect(detail.querySelector('b')).toBeNull();
  });
});

describe('Codex reasoning summary picker', () => {
  it('names the summary in use, also when not reported, through the generic setting picker', () => {
    const setting: AgentSetting = {
      id: 'summary',
      label: 'Reasoning summary',
      current: 'auto',
      note: 'Applies from the next message',
      choices: [
        { id: 'auto', label: 'Auto (not reported)' },
        { id: 'concise', label: 'Concise' },
        { id: 'detailed', label: 'Detailed' },
        { id: 'none', label: 'None' },
      ],
    };
    const view = render(<SettingPicker setting={setting} harness="Codex" onPick={() => {}} />);
    expect(view.container.querySelector('[data-agent-setting="summary"]')).toHaveAccessibleName('Reasoning summary: Auto (not reported)');
  });
});
