/**
 * The one-time notice under the top bar that this profile's stored permission defaults were converted from Ask to Auto
 * (docs/design/agent-pane-controls.md "Permission modes"): what changed for which agent, where the settings file as it
 * was is kept, and where to change the default. Main decides whether it is due and hands it out in one run of the app
 * only (`agent:permission-defaults-notice`); Dismiss, or opening Preferences from it, ends it. A notice that cannot be
 * read is simply not shown: nothing here can hold up the window.
 */
import { useEffect, useState } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { ASK_PERMISSIONS, DEFAULT_AGENT_PERMISSIONS, type ConvertedHarness, type PermissionDefaultsNotice as Notice } from '@shared/agent/permissions';
import { defaultApprovalLabel } from '@shared/agent/startOptions';
import { agentCockpit } from '../providerClient';
import { Button } from '../ui';
import { useSettingsStore } from './settingsStore';

/** "Codex from Ask for approval to Auto-review": one converted agent, by the names its own picker uses. */
export function convertedLine(harness: ConvertedHarness): string {
  const from = defaultApprovalLabel(harness, ASK_PERMISSIONS) ?? 'Ask';
  const to = defaultApprovalLabel(harness, DEFAULT_AGENT_PERMISSIONS) ?? 'Auto';
  return `${HARNESS_LABELS[harness]} from ${from} to ${to}`;
}

export function PermissionDefaultsNotice(): JSX.Element | null {
  const [notice, setNotice] = useState<Notice | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => agentCockpit.agent.permissionDefaultsNotice())
      .then(
        (found) => {
          if (live) setNotice(found);
        },
        // Not read (an error in main, or no such call): no notice, and nothing else is affected.
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, []);
  if (!notice || notice.converted.length === 0) return null;

  const dismiss = (): void => {
    setNotice(null);
    // Main only forgets it for this run; a call that fails changes nothing the user can see.
    void Promise.resolve()
      .then(() => agentCockpit.agent.dismissPermissionDefaultsNotice())
      .catch(() => undefined);
  };

  return (
    <div
      role="region"
      aria-label="Default permissions changed"
      data-permission-defaults-notice
      className="flex shrink-0 items-start gap-[8px] border-b border-edge bg-panel px-[12px] py-[4px] text-[12px]"
    >
      <span role="status" className="min-w-0 flex-1 break-words">
        An update changed this profile’s stored default permissions to Auto, once:{' '}
        {notice.converted.map(convertedLine).join('; ')}. Sessions that already exist keep their own level.{' '}
        {notice.backup ? (
          <>
            The settings file as it was is kept as <span className="font-mono">{notice.backup}</span> in{' '}
            <span className="font-mono">{notice.folder}</span>.{' '}
          </>
        ) : null}
        To change the default, open Preferences, Agents, Default permissions.
      </span>
      <Button
        size="sm"
        onClick={() => {
          dismiss();
          useSettingsStore.getState().openAt('agents');
        }}
      >
        Preferences…
      </Button>
      <Button size="sm" variant="ghost" onClick={dismiss}>
        Dismiss
      </Button>
    </div>
  );
}
