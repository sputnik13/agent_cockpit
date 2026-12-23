// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import { AgentPermissionDefaults } from './AgentPermissionDefaults';

const codexSelect = (view: ReturnType<typeof render>) => view.getByLabelText('Codex permissions') as HTMLSelectElement;

describe('Preferences: agent permission defaults', () => {
  afterEach(cleanup);
  it('shows today’s defaults when the setting is absent and saves a safe change at once', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={undefined} onChange={onChange} />);
    const claude = view.getByLabelText('Claude permission mode') as HTMLSelectElement;
    expect(claude.value).toBe('default');
    expect(codexSelect(view).value).toBe('ask');
    // One Codex picker; no separate approval policy or sandbox control.
    expect(view.queryByLabelText('Codex approval policy')).toBeNull();
    expect(view.queryByLabelText('Codex sandbox')).toBeNull();
    fireEvent.change(claude, { target: { value: 'auto' } });
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'auto' } }, false);
    fireEvent.change(codexSelect(view), { target: { value: 'read-only' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, codex: { approvalPolicy: 'on-request', sandbox: 'read-only' } }, false);
  });

  it("offers Claude's Don't ask as a safe default, saved at once without a confirm", () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={DEFAULT_AGENT_PERMISSIONS} onChange={onChange} />);
    const claude = view.getByLabelText('Claude permission mode') as HTMLSelectElement;
    expect(Array.from(claude.options).map((o) => o.textContent)).toContain("Don't ask");
    fireEvent.change(claude, { target: { value: 'dontAsk' } });
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'dontAsk' } }, false);
  });

  it("offers every Codex preset, Auto-review included, and every Claude mode, Auto included", () => {
    const view = render(<AgentPermissionDefaults value={DEFAULT_AGENT_PERMISSIONS} onChange={vi.fn()} />);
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
    const view = render(<AgentPermissionDefaults value={DEFAULT_AGENT_PERMISSIONS} onChange={onChange} />);
    fireEvent.change(codexSelect(view), { target: { value: 'auto-review' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(view.getByRole('alertdialog', { name: 'Confirm default Auto-review' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Confirm Auto-review' }));
    expect(onChange).toHaveBeenCalledWith(
      { ...DEFAULT_AGENT_PERMISSIONS, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } },
      true,
    );
  });

  it('a stored Auto-review default shows as Auto-review (all three values matched), and leaving it drops the reviewer', () => {
    const onChange = vi.fn();
    const stored: AgentPermissions = {
      ...DEFAULT_AGENT_PERMISSIONS,
      codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    };
    const view = render(<AgentPermissionDefaults value={stored} onChange={onChange} />);
    expect(codexSelect(view).value).toBe('auto-review');
    expect(view.container.textContent!.includes('! unsafe')).toBe(true);
    fireEvent.change(codexSelect(view), { target: { value: 'ask' } });
    expect(onChange).toHaveBeenLastCalledWith(DEFAULT_AGENT_PERMISSIONS, false);
    expect(onChange.mock.lastCall![0].codex).not.toHaveProperty('approvalsReviewer');
  });

  it('a stored auto_review reviewer on values that are no preset shows as Custom naming the reviewer', () => {
    const stored: AgentPermissions = {
      ...DEFAULT_AGENT_PERMISSIONS,
      codex: { approvalPolicy: 'untrusted', sandbox: 'read-only', approvalsReviewer: 'auto_review' },
    };
    const view = render(<AgentPermissionDefaults value={stored} onChange={vi.fn()} />);
    expect(codexSelect(view).value).toBe('custom');
    expect(codexSelect(view).selectedOptions[0]!.textContent).toBe('Custom (untrusted, read-only, auto_review) (unsafe)');
  });

  it('offers the Antigravity levels it sets (Auto withheld), Ask by default, a safe one saved at once (P3)', () => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={undefined} onChange={onChange} />);
    const agy = view.getByLabelText('Antigravity permissions') as HTMLSelectElement;
    expect(agy.value).toBe('default');
    expect(Array.from(agy.options).map((o) => o.value)).toEqual(['plan', 'default', 'accept-edits', 'skip-permissions']);
    fireEvent.change(agy, { target: { value: 'accept-edits' } });
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, agy: { agyLevel: 'accept-edits' } }, false);
  });

  it.each([
    ['Antigravity permissions', 'skip-permissions', { agy: { agyLevel: 'skip-permissions' } }],
    ['Claude permission mode', 'bypassPermissions', { claude: { permissionMode: 'bypassPermissions' } }],
    ['Codex permissions', 'full-access', { codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } }],
    ['Codex permissions', 'auto-review', { codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } }],
  ])('a dangerous default (%s: %s) is saved only after an explicit confirm', (label, value, patch) => {
    const onChange = vi.fn();
    const view = render(<AgentPermissionDefaults value={DEFAULT_AGENT_PERMISSIONS} onChange={onChange} />);
    fireEvent.change(view.getByLabelText(label), { target: { value } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(view.getByLabelText(label), { target: { value } });
    fireEvent.click(view.getByRole('button', { name: /^Confirm / }));
    expect(onChange).toHaveBeenCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, ...patch }, true);
  });

  it.each([
    [{ approvalPolicy: 'on-request', sandbox: 'workspace-write' }, 'ask'],
    [{ approvalPolicy: 'on-request', sandbox: 'read-only' }, 'read-only'],
    [{ approvalPolicy: 'never', sandbox: 'danger-full-access' }, 'full-access'],
  ] as const)('a stored pair that is a preset (%o) shows as that preset', (codex, preset) => {
    const view = render(<AgentPermissionDefaults value={{ ...DEFAULT_AGENT_PERMISSIONS, codex }} onChange={vi.fn()} />);
    expect(codexSelect(view).value).toBe(preset);
  });

  it.each([
    [{ approvalPolicy: 'untrusted', sandbox: 'workspace-write' }, 'Custom (untrusted, workspace-write)', false],
    [{ approvalPolicy: 'untrusted', sandbox: 'read-only' }, 'Custom (untrusted, read-only)', false],
    [{ approvalPolicy: 'never', sandbox: 'workspace-write' }, 'Custom (never, workspace-write) (unsafe)', true],
    [{ approvalPolicy: 'on-request', sandbox: 'danger-full-access' }, 'Custom (on-request, danger-full-access) (unsafe)', true],
  ] as const)('a stored pair that is no preset (%o) shows as Custom with its own values and is kept', (codex, text, unsafe) => {
    const onChange = vi.fn();
    const stored: AgentPermissions = { ...DEFAULT_AGENT_PERMISSIONS, codex };
    const view = render(<AgentPermissionDefaults value={stored} onChange={onChange} />);
    expect(codexSelect(view).value).toBe('custom');
    expect(codexSelect(view).selectedOptions[0]!.textContent).toBe(text);
    expect(view.container.textContent!.includes('! unsafe')).toBe(unsafe);
    // A change to the other harness keeps the stored Codex pair as it is.
    fireEvent.change(view.getByLabelText('Claude permission mode'), { target: { value: 'plan' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...stored, claude: { permissionMode: 'plan' } }, false);
    // Choosing a preset replaces both values.
    fireEvent.change(codexSelect(view), { target: { value: 'ask' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...DEFAULT_AGENT_PERMISSIONS, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' } }, false);
  });
});
