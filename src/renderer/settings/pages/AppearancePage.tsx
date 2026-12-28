/**
 * Appearance: colour scheme (the picker, "Match the system" and its light and dark choices), the terminal and code
 * font and its size, and diagram width (docs/design/ui-ux-revamp.md, "Colour schemes" and "Preferences redesign").
 */
import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import {
  SCHEMES,
  SCHEME_IDS,
  isUserSchemeId,
  schemeRecord,
  userSchemeList,
  USER_SCHEME_PREFIX,
  type AnySchemeId,
  type SchemeId,
  type SchemeRecord,
} from '@shared/schemes';
import {
  DIAGRAM_WIDTH_OPTIONS,
  FONT_FAMILY_OPTIONS,
  SCHEME_OPTIONS,
  type DiagramWidth,
  type SelectOptionDef,
} from '@shared/settings';
import { Button, cn } from '../../ui';
import { AlertIcon, CheckIcon } from '../../ui/icons';
import { useUserSchemesStore } from '../userSchemesStore';
import { useSettingsStore } from '../settingsStore';
import { FontSizeRow, SettingRow, Switch, type RowIds } from '../SettingRow';
import { schemeCssVars } from '../scheme';
import { useSchemeId, useSystemDark, useUserSchemesVersion } from '../useSchemeId';
import { SelectRow, type RowComponents } from './rows';
import { ipcErrorText } from '../../providerClient/ipcError';

/** Schemes whose text does not reach the contrast targets; their card says so in words, not by colour. */
const LOW_CONTRAST: ReadonlySet<SchemeId> = new Set(['solarized-dark-classic']);

/** One scheme as a card: a small sample drawn in that scheme's own colours, its name, and a check when in force. */
function SchemeCard({
  scheme,
  group,
  checked,
  onPick,
}: {
  scheme: SchemeRecord;
  group: string;
  checked: boolean;
  onPick: (id: AnySchemeId) => void;
}): JSX.Element {
  const id = scheme.id;
  // The card's own scheme values, so the sample shows it whatever scheme the app is in.
  const own = useMemo(() => schemeCssVars(scheme) as CSSProperties, [scheme]);
  const lowContrast = LOW_CONTRAST.has(id as SchemeId);
  const mine = isUserSchemeId(id);
  return (
    <label
      data-scheme={id}
      className={cn(
        // A column, so a card stretched to its row's height (one with "Lower contrast" under it) grows its name strip.
        'flex w-[150px] shrink-0 cursor-pointer flex-col rounded border',
        // Picked: an accent border (with the check below); keyboard focus: the focus ring outside it.
        checked ? 'border-accent shadow-[0_0_0_1px_var(--color-accent)]' : 'border-edge-strong hover:border-control-edge',
        'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
      )}
    >
      <input
        type="radio"
        name={group}
        value={id}
        checked={checked}
        onChange={() => onPick(id)}
        aria-label={lowContrast ? `${scheme.label}, lower contrast` : mine ? `${scheme.label}, your scheme file` : scheme.label}
        className="sr-only"
      />
      <span aria-hidden style={own} className="flex flex-1 flex-col overflow-hidden rounded-[4px]">
        <span className="flex h-[54px] flex-col justify-center gap-[4px] bg-bg px-[9px] font-mono text-[10px] leading-tight">
          <span className="text-fg">
            const <span style={{ color: 'var(--syn-function)' }}>total</span> ={' '}
            <span style={{ color: 'var(--syn-number)' }}>42</span>
          </span>
          <span>
            <span className="text-added">+ added</span> <span className="text-removed">− removed</span>
          </span>
        </span>
        <span className="flex flex-1 items-start gap-[5px] border-t border-edge bg-panel px-[9px] py-[4px] text-[12px] leading-[16px] text-fg">
          {checked ? <CheckIcon className="mt-[2px] h-[12px] w-[12px] shrink-0" /> : null}
          <span className="min-w-0 break-words">{scheme.label}</span>
        </span>
      </span>
      {lowContrast || mine ? (
        <span aria-hidden className="block px-[2px] pt-[2px] text-[11px] text-dim">
          {lowContrast ? 'Lower contrast' : 'Your scheme file'}
        </span>
      ) : null}
    </label>
  );
}

/** Every scheme the picker offers: the built-in ones, then the user's loaded scheme files (in file-name order). */
function useSchemeList(): SchemeRecord[] {
  const version = useUserSchemesVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the version is what changes the user list
  return useMemo(() => [...SCHEME_IDS.map((id) => SCHEMES[id] as SchemeRecord), ...userSchemeList()], [version]);
}

/** The id a stored user scheme gives in words (its file's id), for a choice whose file is not loaded now. */
const userSlug = (id: string): string => id.slice(USER_SCHEME_PREFIX.length);

/**
 * User-made scheme files (package 18): where they go, Open folder and Reload, the loaded ones with any role under its
 * contrast target, and every refused file with the reason (also in Logs). Preferences reads the folder again when it
 * shows this, so an edited file is picked up by reopening Preferences or pressing Reload.
 */
function UserSchemeFiles(): JSX.Element {
  const dir = useUserSchemesStore((s) => s.dir);
  const info = useUserSchemesStore((s) => s.info);
  const problems = useUserSchemesStore((s) => s.problems);
  const error = useUserSchemesStore((s) => s.error);
  const reloading = useUserSchemesStore((s) => s.reloading);
  const reload = useUserSchemesStore((s) => s.reload);
  const colorScheme = useSettingsStore((s) => s.settings.colorScheme);
  const lightScheme = useSettingsStore((s) => s.settings.lightScheme);
  const darkScheme = useSettingsStore((s) => s.settings.darkScheme);
  useUserSchemesVersion();
  const missing = [...new Set([colorScheme, lightScheme, darkScheme].filter((id) => isUserSchemeId(id) && !schemeRecord(id)))];
  useEffect(() => {
    void reload();
  }, [reload]);
  const [openError, setOpenError] = useState<string | null>(null);
  const openFolder = (): void => {
    setOpenError(null);
    void Promise.resolve()
      .then(() => window.api.userSchemes.openFolder())
      .catch((err: unknown) => setOpenError(ipcErrorText(err)));
  };
  const withNotes = info.filter((i) => i.contrast.length > 0);
  return (
    <section aria-label="Your scheme files" data-user-schemes className="mt-[10px] flex flex-col gap-[6px] text-[12px] text-dim">
      <div className="flex flex-wrap items-center gap-[8px]">
        <span className="min-w-0 flex-1">
          Your own schemes: JSON files in <span className="break-all font-mono text-fg">{dir ?? 'the themes folder of the profile'}</span>{' '}
          (only read, never changed).
        </span>
        <Button size="sm" onClick={openFolder}>
          Open folder
        </Button>
        <Button size="sm" disabled={reloading} onClick={() => void reload()}>
          {reloading ? 'Reading…' : 'Reload'}
        </Button>
      </div>
      {openError ? (
        <p role="alert" className="flex items-start gap-[6px] text-warn">
          <AlertIcon size={12} className="mt-[2px] shrink-0" />
          <span>Could not open the folder: {openError}</span>
        </p>
      ) : null}
      {missing.map((id) => (
        <p key={id} role="status" className="flex items-start gap-[6px] text-warn">
          <AlertIcon size={12} className="mt-[2px] shrink-0" />
          <span>
            The scheme file for “{userSlug(id)}” is not loaded; a built-in scheme is shown in its place until it loads.
          </span>
        </p>
      ))}
      {withNotes.map((i) => (
        <p key={i.id} className="flex items-start gap-[6px]">
          <AlertIcon size={12} className="mt-[2px] shrink-0 text-warn" />
          <span>
            <span className="text-fg">{i.label}</span> ({i.file}): under its contrast target:{' '}
            {i.contrast.map((c) => `${c.role} ${c.ratio}:1 (needs ${c.target}:1)`).join(', ')}.
          </span>
        </p>
      ))}
      {problems.length > 0 || error ? (
        <div role="alert" data-user-scheme-problems className="flex flex-col gap-[4px] rounded border border-warn px-[8px] py-[6px]">
          <p className="flex items-center gap-[6px] font-semibold text-warn">
            <AlertIcon size={12} />
            {error ? 'Your scheme files could not be read' : `${problems.length === 1 ? 'A scheme file was' : `${problems.length} scheme files were`} not loaded`}
          </p>
          {error ? <p>{error}</p> : null}
          <ul className="flex flex-col gap-[2px]">
            {problems.map((p) => (
              <li key={`${p.file}\n${p.problem}`}>
                <span className="font-mono text-fg">{p.file}</span>: {p.problem}
              </li>
            ))}
          </ul>
          <p>The app uses the built-in schemes in their place. The same list is in Logs.</p>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The scheme picker: a radio group of cards, one Tab stop, arrows move between schemes (native radios). The checked
 * card is the scheme in force. With "Match the system" off, a pick sets the scheme; with it on, a pick sets the
 * scheme for what the system shows now (its light or dark choice), so what is picked is what is shown.
 */
function SchemePickerRow(): JSX.Element {
  const match = useSettingsStore((s) => s.settings.matchSystemScheme);
  const set = useSettingsStore((s) => s.set);
  const active = useSchemeId();
  const systemDark = useSystemDark();
  const group = useId();
  const schemes = useSchemeList();
  const pick = (id: AnySchemeId): void => {
    if (!match) void set({ colorScheme: id });
    else void set(systemDark ? { darkScheme: id } : { lightScheme: id });
  };
  const description = match
    ? `Match the system is on: a scheme picked here is used while the system is ${systemDark ? 'dark' : 'light'}.`
    : undefined;
  return (
    // With "Match the system" on, a card click edits the light or dark choice, and the stored colorScheme is not on
    // screen; the row's changed mark and Reset follow the choice the checked card shows.
    <SettingRow
      id="colorScheme"
      stacked
      {...(description ? { description } : {})}
      {...(match ? { valueId: systemDark ? 'darkScheme' : 'lightScheme' } : {})}
    >
      {(ids: RowIds) => (
        <>
          <div
            role="radiogroup"
            aria-labelledby={ids.nameId}
            aria-describedby={ids.descriptionId}
            className="flex flex-wrap gap-[10px] py-[2px]"
          >
            {schemes.map((scheme) => (
              <SchemeCard key={scheme.id} scheme={scheme} group={group} checked={scheme.id === active} onPick={pick} />
            ))}
          </div>
          <UserSchemeFiles />
        </>
      )}
    </SettingRow>
  );
}

/**
 * "Match the system". Turning it off keeps the scheme on screen: the scheme in force becomes the chosen scheme, so
 * nothing changes colour until the user picks another.
 */
function MatchSystemRow(): JSX.Element {
  const match = useSettingsStore((s) => s.settings.matchSystemScheme);
  const set = useSettingsStore((s) => s.set);
  const active = useSchemeId();
  return (
    <SettingRow id="matchSystemScheme">
      {(ids) => (
        <Switch
          ids={ids}
          checked={match}
          onChange={(on) => void set(on ? { matchSystemScheme: true } : { matchSystemScheme: false, colorScheme: active })}
        />
      )}
    </SettingRow>
  );
}

/** The light or dark choice of "Match the system"; any scheme can be either. */
function SystemSchemeRow({ id }: { id: 'lightScheme' | 'darkScheme' }): JSX.Element {
  const value = useSettingsStore((s) => s.settings[id]);
  const set = useSettingsStore((s) => s.set);
  const version = useUserSchemesVersion();
  // The built-in schemes, the loaded user schemes, and a stored user scheme whose file is not loaded (named so).
  const options: SelectOptionDef[] = useMemo(() => {
    const user = userSchemeList().map((r) => ({ value: r.id, label: `${r.label} (your file)` }));
    const all = [...SCHEME_OPTIONS, ...user];
    return all.some((o) => o.value === value) ? all : [...all, { value, label: `${userSlug(value)} (file not loaded)` }];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the version is what changes the user list
  }, [value, version]);
  return (
    <SelectRow
      id={id}
      value={value}
      options={options}
      className="pl-[18px]"
      onChange={(v) => void set({ [id]: v as AnySchemeId })}
    />
  );
}

function LightSchemeRow(): JSX.Element {
  return <SystemSchemeRow id="lightScheme" />;
}

function DarkSchemeRow(): JSX.Element {
  return <SystemSchemeRow id="darkScheme" />;
}

function FontFamilyRow(): JSX.Element {
  const fontFamily = useSettingsStore((s) => s.settings.fontFamily);
  const fonts = useSettingsStore((s) => s.fonts);
  const set = useSettingsStore((s) => s.set);
  // Prefer the full system font list; fall back to the curated set. Always include the current value so the
  // Select shows it even if enumeration fails. Memoized for a stable array identity so the Select's options
  // don't churn every render (which made Radix flip its controlled state).
  const options: SelectOptionDef[] = useMemo(() => {
    const base: SelectOptionDef[] = fonts.length > 0 ? fonts.map((f) => ({ value: f, label: f })) : FONT_FAMILY_OPTIONS;
    return base.some((o) => o.value === fontFamily) ? base : [{ value: fontFamily, label: fontFamily }, ...base];
  }, [fonts, fontFamily]);
  return <SelectRow id="fontFamily" value={fontFamily} options={options} onChange={(v) => void set({ fontFamily: v })} />;
}

function FontPreview(): JSX.Element {
  return (
    <div
      aria-hidden
      className="mb-[4px] truncate rounded border border-edge bg-bg px-[12px] py-[8px] font-mono text-fg"
      style={{ fontSize: 'var(--mono-size)' }}
    >
      The quick brown fox · 0O 1lI · const sum = (a, b) =&gt; a + b
    </div>
  );
}

function FontSizeWithPreview(): JSX.Element {
  return (
    <>
      <FontSizeRow />
      <FontPreview />
    </>
  );
}

function DiagramWidthRow(): JSX.Element {
  const diagramWidth = useSettingsStore((s) => s.settings.diagramWidth);
  const set = useSettingsStore((s) => s.set);
  return (
    <SelectRow
      id="diagramWidth"
      value={diagramWidth}
      options={DIAGRAM_WIDTH_OPTIONS}
      onChange={(v) => void set({ diagramWidth: v as DiagramWidth })}
    />
  );
}

export const APPEARANCE_ROWS: RowComponents = {
  colorScheme: SchemePickerRow,
  matchSystemScheme: MatchSystemRow,
  lightScheme: LightSchemeRow,
  darkScheme: DarkSchemeRow,
  fontFamily: FontFamilyRow,
  fontSize: FontSizeWithPreview,
  diagramWidth: DiagramWidthRow,
};
