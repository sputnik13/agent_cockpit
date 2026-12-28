// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { ASK_PERMISSIONS as ASK, DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { AGY_AUTO_DESCRIPTION } from '@shared/agent/agy';
import { AgentPermissionDefaults, PI_DEFAULT_LINE, requestPermissionDefaultsReset } from './AgentPermissionDefaults';

const codexSelect = (view: ReturnType<typeof render>) => view.getByLabelText('Codex permissions') as HTMLSelectElement;

describe('Preferences: agent permission defaults', () => {
  afterEach(cleanup);
  it('a value that is not there shows Ask, as a stored one that is absent reads: never the shipped Auto', () => {
    const view = render(<AgentPermissionDefaults value={undefined} onChange={vi.fn()} />);
    expect((view.getByLabelText('Claude permission mode') as HTMLSelectElement).value).toBe('default');
    expect(codexSelect(view).value).toBe('ask');
    expect((view.getByLabelText('Antigravity permissions') as HTMLSelectElement).value).toBe('default');
  });

  it('shows Auto on every harness when the profile holds the shipped default, with no confirm pending, and says Pi never asks', () => {
    const value = DEFAULT_AGENT_PERMISSIONS;
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={value} onChange={onChange} />);
    expect((view.getByLabelText('Claude permission mode') as HTMLSelectElement).value).toBe('auto');
    expect(codexSelect(view).value).toBe('auto-review');
    expect((view.getByLabelText('Antigravity permissions') as HTMLSelectElement).value).toBe('auto');
    // Codex Auto-review keeps its unsafe badge (its reviewer answers instead of the user); nothing asks to be confirmed.
    expect(view.container.textContent!.includes('! unsafe')).toBe(true);
    expect(view.queryByRole('alertdialog')).toBeNull();
    // Pi has no approval step: no picker, one line that says so.
    expect(view.queryByLabelText(/Pi /)).toBeNull();
    expect(view.container.querySelector('[data-pi-permission-default]')!.textContent).toBe(`Pi: ${PI_DEFAULT_LINE}`);
    expect(PI_DEFAULT_LINE).toMatch(/^Pi never asks/);
    // Another change on a fresh profile is saved at once and keeps the shipped Auto-review, unconfirmed.
    fireEvent.change(view.getByLabelText('Claude permission mode'), { target: { value: 'plan' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'plan' } }, false);
    fireEvent.change(view.getByLabelText('Antigravity permissions'), { target: { value: 'default' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, agy: { agyLevel: 'default' } }, false);
    // Leaving Auto-review for Ask for approval writes the pair alone.
    fireEvent.change(codexSelect(view), { target: { value: 'ask' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } }, false);
    expect(view.queryByRole('alertdialog')).toBeNull();
  });

  it('a profile that stored Ask shows Ask on every harness, and a safe change is saved at once', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    const claude = view.getByLabelText('Claude permission mode') as HTMLSelectElement;
    expect(claude.value).toBe('default');
    expect(codexSelect(view).value).toBe('ask');
    expect((view.getByLabelText('Antigravity permissions') as HTMLSelectElement).value).toBe('default');
    expect(view.container.textContent!.includes('! unsafe')).toBe(false);
    // One Codex picker; no separate approval policy or sandbox control.
    expect(view.queryByLabelText('Codex approval policy')).toBeNull();
    expect(view.queryByLabelText('Codex sandbox')).toBeNull();
    fireEvent.change(claude, { target: { value: 'auto' } });
    expect(onChange).toHaveBeenCalledWith({ ...ASK, claude: { permissionMode: 'auto' } }, false);
    fireEvent.change(codexSelect(view), { target: { value: 'read-only' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...ASK, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' } }, false);
  });

  it("offers Claude's Don't ask as a safe default, saved at once without a confirm", () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    const claude = view.getByLabelText('Claude permission mode') as HTMLSelectElement;
    expect(Array.from(claude.options).map((o) => o.textContent)).toContain("Don't ask");
    fireEvent.change(claude, { target: { value: 'dontAsk' } });
    expect(onChange).toHaveBeenCalledWith({ ...ASK, claude: { permissionMode: 'dontAsk' } }, false);
  });

  it("offers every Codex preset, Auto-review included, and every Claude mode, Auto included", () => {
    const view = render(<AgentPermissionDefaults value={ASK} onChange={vi.fn()} />);
    expect(Array.from(codexSelect(view).options).map((o) => o.textContent)).toEqual([
      'Ask for approval',
      'Auto-review (unsafe)',
      'Full Access (unsafe)',
      'Read Only',
    ]);
    const claude = view.getByLabelText('Claude permission mode') as HTMLSelectElement;
    expect(Array.from(claude.options).map((o) => o.value)).toEqual(['default', 'dontAsk', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']);
  });

  it('Auto-review as the default is saved with its reviewer only after the confirm', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    fireEvent.change(codexSelect(view), { target: { value: 'auto-review' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(view.getByRole('alertdialog', { name: 'Confirm default Auto-review' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Confirm Auto-review' }));
    expect(onChange).toHaveBeenCalledWith(
      { ...ASK, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } },
      true,
    );
  });

  it('a stored Auto-review default shows as Auto-review (all three values matched), and leaving it drops the reviewer', () => {
    const onChange = vi.fn();
    const stored: AgentPermissions = {
      ...ASK,
      codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    };
    const view = render(<AgentPermissionDefaults value={stored} onChange={onChange} />);
    expect(codexSelect(view).value).toBe('auto-review');
    expect(view.container.textContent!.includes('! unsafe')).toBe(true);
    fireEvent.change(codexSelect(view), { target: { value: 'ask' } });
    expect(onChange).toHaveBeenLastCalledWith(ASK, false);
    expect(onChange.mock.lastCall![0].codex).not.toHaveProperty('approvalsReviewer');
  });

  it('a stored auto_review reviewer on values that are no preset shows as Custom naming the reviewer', () => {
    const stored: AgentPermissions = {
      ...ASK,
      codex: { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'auto_review' },
    };
    const view = render(<AgentPermissionDefaults value={stored} onChange={vi.fn()} />);
    expect(codexSelect(view).value).toBe('custom');
    expect(codexSelect(view).selectedOptions[0]!.textContent).toBe('Custom (untrusted, read-only, auto_review) (unsafe)');
  });

  it('offers the Antigravity levels it sets, Auto included (not unsafe, no confirm), a safe one saved at once (P3)', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    const agy = view.getByLabelText('Antigravity permissions') as HTMLSelectElement;
    expect(agy.value).toBe('default');
    expect(Array.from(agy.options).map((o) => o.textContent)).toEqual(['Plan', 'Ask', 'Accept edits', 'Auto', 'Skip permissions (unsafe)']);
    // What Auto does is said once, in its description.
    expect(Array.from(agy.options).find((o) => o.value === 'auto')!.title.startsWith(AGY_AUTO_DESCRIPTION)).toBe(true);
    fireEvent.change(agy, { target: { value: 'accept-edits' } });
    expect(onChange).toHaveBeenCalledWith({ ...ASK, agy: { agyLevel: 'accept-edits' } }, false);
    fireEvent.change(agy, { target: { value: 'auto' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...ASK, agy: { agyLevel: 'auto' } }, false);
    expect(view.queryByRole('alertdialog')).toBeNull();
    // Claude Auto needs no confirm either.
    fireEvent.change(view.getByLabelText('Claude permission mode'), { target: { value: 'auto' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...ASK, claude: { permissionMode: 'auto' } }, false);
  });

  it('the dangerous value in force is not asked about again; another dangerous one still is', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={DEFAULT_AGENT_PERMISSIONS} onChange={onChange} />);
    // Choosing the shipped Auto-review again (it is in force) saves as it is, unconfirmed: nothing new is dangerous.
    fireEvent.change(codexSelect(view), { target: { value: 'auto-review' } });
    expect(view.queryByRole('alertdialog')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(DEFAULT_AGENT_PERMISSIONS, false);
    // Full Access is not in force: it asks.
    onChange.mockClear();
    fireEvent.change(codexSelect(view), { target: { value: 'full-access' } });
    expect(view.getByRole('alertdialog')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a Reset to the shipped default from a stored Ask is asked in the row: Auto-review is a dangerous value the profile does not hold', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    act(() => void expect(requestPermissionDefaultsReset()).toBe(true));
    const dialog = view.getByRole('alertdialog', { name: 'Confirm the reset to the defaults' });
    expect(dialog.textContent).toMatch(/The defaults start new sessions with Auto-review: /);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(view.queryByRole('alertdialog')).toBeNull();
    act(() => void requestPermissionDefaultsReset());
    fireEvent.click(view.getByRole('button', { name: 'Confirm the defaults' }));
    expect(onChange).toHaveBeenCalledWith(DEFAULT_AGENT_PERMISSIONS, true);
    view.unmount();
    // No mounted row: the caller is told nothing took the request (it then sends the reset unconfirmed, which main refuses).
    expect(requestPermissionDefaultsReset()).toBe(false);
  });

  it.each([
    ['Antigravity permissions', 'skip-permissions', { agy: { agyLevel: 'skip-permissions' } }],
    ['Claude permission mode', 'bypassPermissions', { claude: { permissionMode: 'bypassPermissions' } }],
    ['Codex permissions', 'full-access', { codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } }],
    ['Codex permissions', 'auto-review', { codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } }],
  ])('a dangerous default (%s: %s) is saved only after an explicit confirm', (label, value, patch) => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={ASK} onChange={onChange} />);
    fireEvent.change(view.getByLabelText(label), { target: { value } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(view.getByLabelText(label), { target: { value } });
    fireEvent.click(view.getByRole('button', { name: /^Confirm / }));
    expect(onChange).toHaveBeenCalledWith({ ...ASK, ...patch }, true);
  });

  it.each([
    [{ approvalPolicy: 'on-request', sandbox: 'workspace-write' }, 'ask'],
    [{ approvalPolicy: 'on-request', sandbox: 'read-only' }, 'read-only'],
    [{ approvalPolicy: 'never', sandbox: 'danger-full-access' }, 'full-access'],
  ] as const)('a stored pair that is a preset (%o) shows as that preset', (codex, preset) => {
    const view = render(<AgentPermissionDefaults value={{ ...ASK, codex }} onChange={vi.fn()} />);
    expect(codexSelect(view).value).toBe(preset);
  });

  it.each([
    [{ approvalPolicy: 'untrusted', sandbox: 'workspace-write' }, 'Custom (untrusted, workspace-write)', false],
    [{ approvalPolicy: 'untrusted', sandbox: 'read-only' }, 'Custom (untrusted, read-only)', false],
    [{ approvalPolicy: 'never', sandbox: 'workspace-write' }, 'Custom (never, workspace-write) (unsafe)', true],
    [{ approvalPolicy: 'on-request', sandbox: 'danger-full-access' }, 'Custom (on-request, danger-full-access) (unsafe)', true],
  ] as const)('a stored pair that is no preset (%o) shows as Custom with its own values and is kept', (codex, text, unsafe) => {
    const onChange = vi.fn();
    const stored: AgentPermissions = { ...ASK, codex };
    const view = render(<AgentPermissionDefaults value={stored} onChange={onChange} />);
    expect(codexSelect(view).value).toBe('custom');
    expect(codexSelect(view).selectedOptions[0]!.textContent).toBe(text);
    expect(view.container.textContent!.includes('! unsafe')).toBe(unsafe);
    // A change to the other harness keeps the stored Codex pair as it is.
    fireEvent.change(view.getByLabelText('Claude permission mode'), { target: { value: 'plan' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...stored, claude: { permissionMode: 'plan' } }, false);
    // Choosing a preset replaces both values.
    fireEvent.change(codexSelect(view), { target: { value: 'ask' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...ASK, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } }, false);
  });
});
