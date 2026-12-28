import { describe, expect, it } from 'vitest';
import {
  claudeSdkReason,
  claudeSdkRequiredText,
  claudeSdkStateOf,
  claudeSdkStateText,
  isClaudeSdkRequired,
  withoutSdkCode,
  type ClaudeSdkState,
} from './claudeSdk';

describe('the Claude Agent SDK refusal', () => {
  const states: ClaudeSdkState[] = [
    { status: 'missing' },
    { status: 'declined' },
    { status: 'failed', kind: 'offline', detail: '' },
    { status: 'failed', kind: 'integrity', detail: '' },
    { status: 'failed', kind: 'disk-full', detail: '' },
  ];

  it('carries its state through the IPC wrapper and reads back the same', () => {
    for (const state of states) {
      const wrapped = new Error(`Error invoking remote method 'agent:start': Error: ${claudeSdkRequiredText(state)}`);
      expect(isClaudeSdkRequired(wrapped)).toBe(true);
      expect(claudeSdkStateOf(wrapped)).toEqual(state);
    }
    expect(isClaudeSdkRequired(new Error('agent-consent-required: x'))).toBe(false);
    expect(claudeSdkStateOf('nothing')).toBeNull();
  });

  it('reads as a sentence once the code is removed, and names the actionable cause', () => {
    const t = withoutSdkCode(claudeSdkRequiredText({ status: 'failed', kind: 'disk-full', detail: 'ENOSPC' }));
    expect(t).not.toContain('claude-sdk-required');
    expect(t).toContain('not enough disk space');
    expect(claudeSdkStateText({ status: 'failed', kind: 'offline', detail: '' })).toContain('could not be reached');
    expect(claudeSdkStateText({ status: 'failed', kind: 'integrity', detail: '' })).toContain('checksum');
    expect(claudeSdkReason({ status: 'missing' })).toBe('SDK not installed');
    expect(claudeSdkReason({ status: 'declined' })).toContain('cancelled');
  });
});
