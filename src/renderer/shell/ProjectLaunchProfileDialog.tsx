import { useEffect, useState } from 'react';
import type { LaunchProfileRegistry } from '@shared/agent/launchProfiles';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { Button, Dialog, Select } from '../ui';

const INHERIT = ':inherit';

export function ProjectLaunchProfileDialog({ project, onOpenChange }: {
  project: { id: string; label: string } | null;
  onOpenChange(open: boolean): void;
}): JSX.Element {
  const [loaded, setLoaded] = useState<{ projectId: string; registry: LaunchProfileRegistry } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [selected, setSelected] = useState(INHERIT);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const projectId = project?.id;
  const registry = loaded?.projectId === projectId ? loaded?.registry ?? null : null;
  useEffect(() => {
    setLoaded(null);
    setError(null);
    if (!projectId) return;
    let current = true;
    Promise.all([agentCockpit.agent.launchProfiles(), agentCockpit.agent.projectLaunchProfile(projectId)]).then(
      ([profiles, profile]) => {
        if (!current) return;
        setLoaded({ projectId, registry: profiles });
        setSaved(profile);
        setSelected(profile ?? INHERIT);
      },
      (err: unknown) => { if (current) setError(ipcErrorText(err)); },
    );
    return () => { current = false; };
  }, [projectId, reload]);

  const defaultLabel = registry?.profiles.find(({ key }) => key === registry.defaultKey)?.label;
  const missing = selected !== INHERIT && !registry?.profiles.some(({ key }) => key === selected);
  const options = [
    { value: INHERIT, label: registry ? `Use app default (${defaultLabel ?? 'No launch profile'})` : 'Use app default' },
    ...(registry?.profiles ?? []).map(({ key, label }) => ({ value: key, label })),
    ...(missing ? [{ value: selected, label: `${selected} (unavailable)`, disabled: true }] : []),
  ];
  const apply = async (): Promise<void> => {
    if (!projectId || !registry || missing || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (selected === INHERIT) await agentCockpit.agent.setProjectLaunchProfile(projectId, null, saved);
      else await agentCockpit.agent.setProjectLaunchProfile(projectId, selected, saved, registry.profiles.find(({ key }) => key === selected)?.generation);
      onOpenChange(false);
    } catch (err) {
      setError(ipcErrorText(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={project !== null}
      onOpenChange={(next) => { if (!saving || next) onOpenChange(next); }}
      title="Project launch profile"
      description={project ? `Default for new agent windows in ${project.label}. Each window can choose another profile at launch.` : undefined}
      footer={<>
        <Button disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button variant="primary" disabled={!registry || saving || missing || selected === (saved ?? INHERIT)} onClick={() => void apply()}>
          {saving ? 'Saving…' : 'Save default'}
        </Button>
      </>}
    >
      {!registry && !error ? <div role="status" className="text-dim">Loading launch profiles…</div> : null}
      {registry ? <div className="flex flex-col gap-[8px]">
        <Select aria-label="Project launch profile" value={selected} disabled={saving} options={options} onValueChange={(value) => { setSelected(value); setError(null); }} />
        {missing ? <p className="text-warn">Choose an available profile or use the app default.</p> : null}
        {registry.profiles.length === 0 ? <p className="text-dim">Add launch profiles in Preferences under Agents.</p> : null}
      </div> : null}
      {error ? <div role="alert" className="mt-[8px] flex items-center gap-[8px] text-removed">
        <span>{error}</span>
        <Button size="sm" onClick={() => setReload((n) => n + 1)}>Reload profiles</Button>
      </div> : null}
    </Dialog>
  );
}
