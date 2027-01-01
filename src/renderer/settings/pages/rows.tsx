/**
 * Row shapes shared by the pages: a switch and a select bound to one stored setting. A page module maps each of
 * its catalog ids to a component; the dialog renders a category, or the search results, from those maps.
 */
import type { AppSettings, SelectOptionDef } from '@shared/settings';
import { Select } from '../../ui';
import { useSettingsStore } from '../settingsStore';
import { SettingRow, Switch } from '../SettingRow';
import { SETTING_BY_ID, type SettingTag } from '../settingsCatalog';

/** A component per catalog id. */
export type RowComponents = Record<string, () => JSX.Element>;

type BooleanKey = { [K in keyof AppSettings]: AppSettings[K] extends boolean ? K : never }[keyof AppSettings];

export function BoolRow({ id }: { id: BooleanKey }): JSX.Element {
  const checked = useSettingsStore((s) => s.settings[id]);
  const set = useSettingsStore((s) => s.set);
  return (
    <SettingRow id={id}>
      {(ids) => <Switch ids={ids} checked={checked} onChange={(v) => void set({ [id]: v } as Partial<AppSettings>)} />}
    </SettingRow>
  );
}

export function SelectRow({
  id,
  value,
  options,
  onChange,
  width = 'w-[200px]',
  tags,
  className,
}: {
  id: string;
  value: string;
  options: SelectOptionDef[];
  onChange: (value: string) => void;
  width?: string;
  /** Overrides the catalog's tags. */
  tags?: SettingTag[];
  className?: string;
}): JSX.Element {
  return (
    <SettingRow id={id} {...(tags ? { tags } : {})} {...(className ? { className } : {})}>
      {() => <SelectFor id={id} value={value} options={options} onChange={onChange} width={width} />}
    </SettingRow>
  );
}

/** The select of a row; named by the row's own name (Radix's trigger takes a label, not labelledby). */
export function SelectFor({
  id,
  value,
  options,
  onChange,
  width,
}: {
  id: string;
  value: string;
  options: SelectOptionDef[];
  onChange: (value: string) => void;
  width: string;
}): JSX.Element {
  return <Select aria-label={nameOf(id)} className={width} value={value} onValueChange={onChange} options={options} />;
}

const nameOf = (id: string): string => SETTING_BY_ID.get(id)?.name ?? id;
