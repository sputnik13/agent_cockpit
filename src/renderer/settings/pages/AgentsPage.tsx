/**
 * Agents: notifications, how long an idle session is kept, the permission defaults and the approved directories.
 * The permission defaults keep their own channel and confirm row (AgentPermissionDefaults); approved directories
 * are changed only through main's consent channel (useConsentStore).
 */
import { AGENT_IDLE_OPTIONS } from '@shared/settings';
import { useState } from 'react';
import { HARNESS_LABELS } from '@shared/agent/types';
import { Button } from '../../ui';
import { useConsentStore } from '../../agent/consentStore';
import { AgentPermissionDefaults } from '../AgentPermissionDefaults';
import { useSettingsStore } from '../settingsStore';
import { SettingRow } from '../SettingRow';
import { BoolRow, SelectRow, type RowComponents } from './rows';
import { LaunchProfilesEditor } from '../LaunchProfilesEditor';
import { agentCockpit } from '../../providerClient';

function LaunchProfilesRow(): JSX.Element {
  const [open, setOpen] = useState(false);
  if (typeof agentCockpit.agent?.launchProfiles !== 'function') return <></>;
  return <>
    <SettingRow id="agentLaunchProfiles">{({ descriptionId }) => (
      <Button aria-describedby={descriptionId} onClick={() => setOpen(true)}>Configure launch profiles…</Button>
    )}</SettingRow>
    <LaunchProfilesEditor open={open} onOpenChange={setOpen} />
  </>;
}

function IdleRow(): JSX.Element {
  const minutes = useSettingsStore((s) => s.settings.agentIdleMinutes ?? 0);
  const set = useSettingsStore((s) => s.set);
  // A saved period that is not listed (written by hand, or by an older choice) is shown by its own value.
  const options = AGENT_IDLE_OPTIONS.some((o) => o.value === String(minutes))
    ? AGENT_IDLE_OPTIONS
    : [...AGENT_IDLE_OPTIONS, { value: String(minutes), label: `${String(minutes)} minutes` }];
  return (
    <SelectRow
      id="agentIdleMinutes"
      value={String(minutes)}
      options={options}
      onChange={(v) => void set({ agentIdleMinutes: Number(v) })}
    />
  );
}

function PermissionsRow(): JSX.Element {
  const permissions = useSettingsStore((s) => s.settings.agentPermissions);
  const setAgentPermissions = useSettingsStore((s) => s.setAgentPermissions);
  return (
    <SettingRow id="agentPermissions" stacked>
      {() => (
        <div className="w-full">
          <AgentPermissionDefaults value={permissions} onChange={(next, confirmed) => void setAgentPermissions(next, confirmed)} />
        </div>
      )}
    </SettingRow>
  );
}

function ApprovedDirectoriesRow(): JSX.Element {
  const consent = useConsentStore();
  return (
    <SettingRow id="agentConsent" stacked>
      {() => (
        <section aria-label="Approved agent directories" className="w-full" data-agent-consent>
          {consent.error ? <div className="mb-[4px] text-[12px] text-removed">{consent.error}</div> : null}
          {consent.loaded && consent.entries.length === 0 ? (
            <div className="text-[12px] text-dim">No approved directories.</div>
          ) : null}
          <ul className="flex flex-col">
            {consent.entries.map((e) => (
              <li
                key={`${e.harness}:${e.path}`}
                className="flex min-h-[28px] items-center gap-[8px] border-b border-edge text-[12px] last:border-b-0"
                data-agent-consent-entry={`${e.harness}:${e.path}`}
              >
                <span className="shrink-0 rounded-sm border border-edge-strong px-[4px] text-[11px] text-dim">
                  {HARNESS_LABELS[e.harness]}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-fg" title={e.path}>
                  {e.path}
                </span>
                {e.exists ? null : <span className="shrink-0 text-warn">missing</span>}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${HARNESS_LABELS[e.harness]} approval for ${e.path}`}
                  onClick={() => void consent.remove(e)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </SettingRow>
  );
}

export const AGENTS_ROWS: RowComponents = {
  agentNotify: () => <BoolRow id="agentNotify" />,
  agentIdleMinutes: IdleRow,
  agentPermissions: PermissionsRow,
  agentLaunchProfiles: LaunchProfilesRow,
  agentConsent: ApprovedDirectoriesRow,
};
