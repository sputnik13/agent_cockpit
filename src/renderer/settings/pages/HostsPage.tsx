/**
 * Hosts and limits: when an idle remote project is disconnected, and the limits a remote host's terminals run
 * under. These are global today. The design record's per-host overrides are stored with the host record of the
 * host and project model (docs/design/ui-host-project-model.md), which is not built, so there is no override
 * table yet; the limit rows say they are one ceiling shared by every project on a host.
 */
import {
  DEV_ENV_MEMORY_MIN_MB,
  DEV_ENV_MODE_OPTIONS,
  DEV_ENV_TASKS_MIN,
  SESSION_IDLE_TIMEOUT_MAX_MIN,
  type DevEnvMode,
} from '@shared/settings';
import { useSettingsStore } from '../settingsStore';
import { NumberSettingRow } from '../SettingRow';
import { SelectRow, type RowComponents } from './rows';

function IdleTimeoutRow(): JSX.Element {
  const minutes = useSettingsStore((s) => s.settings.sessionIdleTimeoutMin);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="sessionIdleTimeoutMin"
      value={minutes}
      min={0}
      max={SESSION_IDLE_TIMEOUT_MAX_MIN}
      unit="minutes"
      width="w-[72px]"
      onCommit={(n) => void set({ sessionIdleTimeoutMin: n })}
    />
  );
}

function DevEnvModeRow(): JSX.Element {
  const devEnv = useSettingsStore((s) => s.settings.devEnv);
  const set = useSettingsStore((s) => s.set);
  return (
    <SelectRow
      id="devEnv.mode"
      value={devEnv.mode}
      options={DEV_ENV_MODE_OPTIONS}
      width="w-[240px]"
      onChange={(v) => void set({ devEnv: { ...devEnv, mode: v as DevEnvMode } })}
    />
  );
}

function MemoryRow(): JSX.Element {
  const devEnv = useSettingsStore((s) => s.settings.devEnv);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="devEnv.memoryMaxMb"
      value={devEnv.memoryMaxMb}
      min={DEV_ENV_MEMORY_MIN_MB}
      unit="MB"
      stillPhrase={(v, unit) => `the limit is still ${String(v)} ${unit}`}
      onCommit={(n) => void set({ devEnv: { ...useSettingsStore.getState().settings.devEnv, memoryMaxMb: n } })}
    />
  );
}

function TasksRow(): JSX.Element {
  const devEnv = useSettingsStore((s) => s.settings.devEnv);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="devEnv.tasksMax"
      value={devEnv.tasksMax}
      min={DEV_ENV_TASKS_MIN}
      unit="processes"
      stillPhrase={(v, unit) => `the limit is still ${String(v)} ${unit}`}
      onCommit={(n) => void set({ devEnv: { ...useSettingsStore.getState().settings.devEnv, tasksMax: n } })}
    />
  );
}

export const HOSTS_ROWS: RowComponents = {
  sessionIdleTimeoutMin: IdleTimeoutRow,
  'devEnv.mode': DevEnvModeRow,
  'devEnv.memoryMaxMb': MemoryRow,
  'devEnv.tasksMax': TasksRow,
};
