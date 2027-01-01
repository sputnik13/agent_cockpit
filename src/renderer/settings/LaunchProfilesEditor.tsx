import { useEffect, useRef, useState } from 'react';
import { LAUNCH_PROFILE_KEY, type LaunchProfileConfiguration, type LaunchProfileRegistry } from '@shared/agent/launchProfiles';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { addressFieldClass } from '../hosts/AddressFields';
import { Button, Dialog, Field } from '../ui';

interface ProfileDraft {
  id: string;
  key: string;
  label: string;
  location: string;
  saved: boolean;
}

function draftsOf(registry: LaunchProfileRegistry): ProfileDraft[] {
  return registry.profiles.map(({ key, label, location }) => ({ id: key, key, label, location: location ?? '', saved: true }));
}

function readDraft(rows: ProfileDraft[], defaultId: string | null): LaunchProfileConfiguration {
  const profiles = rows.map(({ key, label, location }) => ({ key: key.trim(), label: label.trim(), ...(location.trim() ? { location: location.trim() } : {}) }));
  const keys = new Set<string>();
  for (const profile of profiles) {
    if (!LAUNCH_PROFILE_KEY.test(profile.key)) throw new Error('Enter a profile key using letters, numbers, hyphens or underscores.');
    if (!profile.label) throw new Error(`Enter a display name for ${profile.key}.`);
    if (keys.has(profile.key.toLowerCase())) throw new Error('Each profile needs a unique key.');
    keys.add(profile.key.toLowerCase());
  }
  const defaultKey = rows.find((row) => row.id === defaultId)?.key.trim() ?? null;
  return { profiles, defaultKey };
}

export function LaunchProfilesEditor({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }): JSX.Element {
  const [original, setOriginal] = useState<LaunchProfileRegistry | null>(null);
  const [rows, setRows] = useState<ProfileDraft[]>([]);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const nextId = useRef(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setOriginal(null);
    setError(null);
    agentCockpit.agent.launchProfiles().then(
      (registry) => {
        if (!current) return;
        setRows(draftsOf(registry));
        setDefaultId(registry.defaultKey);
        setOriginal(registry);
      },
      (err: unknown) => { if (current) setError(ipcErrorText(err)); },
    );
    return () => { current = false; };
  }, [open, reload]);

  const apply = async (): Promise<void> => {
    if (!original || saving) return;
    setSaving(true);
    setError(null);
    try {
      const next = readDraft(rows, defaultId);
      await agentCockpit.agent.setLaunchProfiles(next, original);
      onOpenChange(false);
    } catch (err) {
      setError(ipcErrorText(err));
    } finally {
      setSaving(false);
    }
  };

  const edit = (id: string, patch: Partial<ProfileDraft>): void => {
    setRows((previous) => previous.map((row) => row.id === id ? { ...row, ...patch } : row));
    setError(null);
  };

  const add = (): void => {
    const id = `new:${nextId.current++}`;
    setRows((previous) => [...previous, { id, key: '', label: '', location: '', saved: false }]);
    setError(null);
  };

  const removedOrMoved = original?.profiles.some((profile) => !rows.some((row) => row.saved && row.key === profile.key && row.location.trim() === (profile.location ?? '')));
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!saving || next) onOpenChange(next); }}
      title="Agent launch profiles"
      description="Choose a default for native agent sessions and configure named profiles."
      footer={<>
        <Button onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
        <Button variant="primary" disabled={!original || saving} onClick={() => void apply()}>{saving ? 'Saving…' : 'Save profiles'}</Button>
      </>}
    >
      <div className="flex flex-col gap-[12px]">
        {!original && !error ? <div role="status" className="text-dim">Loading launch profiles…</div> : null}
        {original ? (
          <label className="flex items-start gap-[6px]">
            <input type="radio" name="app-launch-profile-default" checked={defaultId === null} disabled={saving}
              onChange={() => { setDefaultId(null); setError(null); }} />
            <span>
              No launch profile
              <span className="block text-dim">Use each harness’s usual configuration on the launch host.</span>
            </span>
          </label>
        ) : null}
        {original ? rows.map((row, index) => (
          <fieldset key={row.id} disabled={saving} className="flex min-w-0 flex-col gap-[8px] rounded border border-edge p-[10px]">
            <legend className="px-[4px] font-medium text-fg">{row.saved ? row.key : `New profile ${index + 1}`}</legend>
            <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
              <Field label="Profile key">
                {(control) => <input {...control} className={addressFieldClass} value={row.key} readOnly={row.saved} maxLength={64} spellCheck={false} onChange={(event) => edit(row.id, { key: event.target.value })} />}
              </Field>
              <Field label="Display name">
                {(control) => <input {...control} className={addressFieldClass} value={row.label} maxLength={100} onChange={(event) => edit(row.id, { label: event.target.value })} />}
              </Field>
            </div>
            <Field label="Home on the launch host" hint="optional">
              {(control) => <input {...control} className={addressFieldClass} value={row.location} maxLength={4096} spellCheck={false}
                placeholder={`~/.agent-cockpit/profiles/${row.key.trim() || '<PROFILE>'}`} onChange={(event) => edit(row.id, { location: event.target.value })} />}
            </Field>
            <div className="flex items-center justify-between gap-[8px]">
              <label className="flex items-center gap-[6px]">
                <input type="radio" name="app-launch-profile-default" checked={defaultId === row.id} onChange={() => { setDefaultId(row.id); setError(null); }} />
                Use as app default
              </label>
              <Button size="sm" variant="ghost" aria-label={`Remove ${row.key || 'new'} profile`} onClick={() => {
                setRows((previous) => previous.filter(({ id }) => id !== row.id));
                if (defaultId === row.id) setDefaultId(null);
                setError(null);
              }}>Remove</Button>
            </div>
          </fieldset>
        )) : null}
        {original ? <Button className="self-start" onClick={add} disabled={saving || rows.length >= 50}>Add profile</Button> : null}
        {removedOrMoved ? <p className="text-warn">Removing a profile or changing its home directory can prevent saved windows from reopening.</p> : null}
        {error ? <div role="alert" className="flex items-center gap-[8px] text-removed">
          <span>{error}</span>
          {!original || error.includes('changed in another window') ? <Button size="sm" onClick={() => setReload((n) => n + 1)}>Reload profiles</Button> : null}
        </div> : null}
      </div>
    </Dialog>
  );
}
