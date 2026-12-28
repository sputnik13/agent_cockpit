/**
 * The setting row and its controls (docs/design/ui-ux-revamp.md, Preferences "Row anatomy";
 * docs/design/ui-design-language.md "Setting row", "Switch"). A row is the name (with its tags and, when the
 * value differs from the default, a leading dot and a Reset link), a description that is always shown, and the
 * control on the right. Number fields save on Enter or when focus leaves them and refuse a value out of range
 * with a message that names the value still in force.
 */
import { createContext, forwardRef, Fragment, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { Button, cn } from '../ui';
import { MinusIcon, PlusIcon } from '../ui/icons';
import { useSettingsStore } from './settingsStore';
import { CATEGORY_LABEL, isChanged, queryTerms, resetPatch, SETTING_BY_ID, TAG_LABEL, type SettingDef, type SettingTag } from './settingsCatalog';
import { DEFAULT_AGENT_PERMISSIONS, newlyDangerous } from '@shared/agent/permissions';
import { requestPermissionDefaultsReset } from './AgentPermissionDefaults';

/** What the dialog tells every row: the search being shown, and where a field reports it holds a refused value. */
export interface RowContextValue {
  /** The search text when the row is a search result (its words are marked, its category named). */
  query: string;
  reportInvalid: (id: string, invalid: boolean) => void;
}

export const RowContext = createContext<RowContextValue>({ query: '', reportInvalid: () => {} });

/** The ids a row gives its control, so the control is named by the row and described by its description. */
export interface RowIds {
  nameId: string;
  descriptionId: string;
}

/** Mark each word of the search in `text`. */
export function Highlight({ text }: { text: string }): JSX.Element {
  const { query } = useContext(RowContext);
  const terms = queryTerms(query);
  if (terms.length === 0) return <>{text}</>;
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return (
    <>
      {text.split(pattern).map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-warn/30 text-fg-strong">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

export function TagChip({ tag }: { tag: SettingTag }): JSX.Element {
  return (
    <span
      data-setting-tag={tag}
      className={cn(
        'inline-flex h-[16px] items-center rounded-full border px-[6px] text-[10px] leading-none',
        tag === 'experimental' ? 'border-warn/70 text-warn' : 'border-edge-strong text-dim',
      )}
    >
      {TAG_LABEL[tag]}
    </span>
  );
}

/**
 * Put one setting back to its default; the permission defaults go through their own channel. Their shipped default
 * holds a dangerous value (Codex Auto-review): a profile that moved off it is asked in the row's own confirm before
 * it goes back (main refuses the change without it), like any other change to a dangerous default.
 */
export function resetSetting(def: SettingDef): void {
  const store = useSettingsStore.getState();
  if (def.id !== 'agentPermissions') return void store.set(resetPatch(def, store.settings));
  const dangerous = newlyDangerous(DEFAULT_AGENT_PERMISSIONS, store.settings.agentPermissions).length > 0;
  if (dangerous && requestPermissionDefaultsReset()) return;
  void store.setAgentPermissions(DEFAULT_AGENT_PERMISSIONS, false);
}

export interface SettingRowProps {
  /** A row of the catalog, by id. */
  id: string;
  /** The control; given the ids that name and describe it. */
  children: (ids: RowIds) => ReactNode;
  /** Shown under the description: a field's error, a confirm in place. */
  below?: ReactNode | ((ids: RowIds) => ReactNode);
  /** The description, when it needs more than the catalog's text. */
  description?: ReactNode;
  /** Put the control under the text instead of beside it (a list). */
  stacked?: boolean;
  /** The tags to show, when they depend on another setting. */
  tags?: SettingTag[];
  /**
   * The catalog row whose changed-from-default mark and Reset this row shows, when its control edits that setting
   * for now (the scheme picker under "Match the system" edits the light or dark choice). Defaults to the row itself.
   */
  valueId?: string;
  className?: string;
}

export function SettingRow({
  id,
  children,
  below,
  description,
  stacked = false,
  tags,
  valueId,
  className,
}: SettingRowProps): JSX.Element {
  const def = SETTING_BY_ID.get(id);
  if (!def) throw new Error(`no setting ${id}`);
  const valueDef = valueId === undefined ? def : SETTING_BY_ID.get(valueId);
  if (!valueDef) throw new Error(`no setting ${valueId}`);
  const settings = useSettingsStore((s) => s.settings);
  const { query } = useContext(RowContext);
  const changed = isChanged(valueDef, settings);
  const nameId = useId();
  const descriptionId = useId();
  const control = children({ nameId, descriptionId });
  return (
    <div
      data-setting={id}
      data-changed={changed || undefined}
      className={cn('flex gap-[16px] border-b border-edge py-[12px] last:border-b-0', stacked ? 'flex-col' : 'items-start', className)}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
          {changed ? (
            <span className="-ml-[12px] mr-[-2px] h-[6px] w-[6px] shrink-0 rounded-full bg-accent" aria-hidden />
          ) : null}
          <span id={nameId} className="text-[13px] font-medium text-fg-strong">
            <Highlight text={def.name} />
          </span>
          {changed ? <span className="sr-only">(changed from the default)</span> : null}
          {(tags ?? def.tags)?.map((t) => <TagChip key={t} tag={t} />)}
          {changed ? (
            <button
              type="button"
              className="rounded-sm text-[12px] text-accent underline underline-offset-2 outline-none hover:text-fg-strong focus-ring"
              aria-label={`Reset ${valueDef.name} to its default`}
              onClick={() => resetSetting(valueDef)}
            >
              Reset
            </button>
          ) : null}
        </div>
        <div id={descriptionId} className="mt-[2px] text-[12px] text-dim">
          {query ? <span className="text-fg">{CATEGORY_LABEL[def.category]} · </span> : null}
          {description ?? <Highlight text={def.description} />}
        </div>
        {typeof below === 'function' ? below({ nameId, descriptionId }) : below}
      </div>
      <div className={cn('flex shrink-0 items-center gap-[8px]', stacked && 'w-full')}>{control}</div>
    </div>
  );
}

/** A switch with its state in words beside it. */
export const Switch = forwardRef<
  HTMLButtonElement,
  { checked: boolean; onChange: (next: boolean) => void; ids: RowIds }
>(function Switch({ checked, onChange, ids }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={ids.nameId}
      aria-describedby={ids.descriptionId}
      onClick={() => onChange(!checked)}
      className="group inline-flex h-[24px] items-center gap-[8px] rounded outline-none focus-ring"
    >
      <span
        aria-hidden
        className={cn(
          'relative inline-block h-[16px] w-[28px] shrink-0 rounded-full border transition-colors',
          checked ? 'border-accent bg-accent' : 'border-control-edge bg-panel-2',
        )}
      >
        <span
          className={cn(
            'absolute top-[2px] h-[10px] w-[10px] rounded-full transition-[left]',
            checked ? 'left-[14px] bg-on-accent' : 'left-[2px] bg-dim',
          )}
        />
      </span>
      <span className="w-[24px] text-left text-[12px] text-fg">{checked ? 'On' : 'Off'}</span>
    </button>
  );
});

export interface NumberSettingProps {
  ids: RowIds;
  /** The row's id, so the dialog can count a field that holds a refused value. */
  settingId: string;
  value: number;
  min: number;
  max?: number;
  unit: string;
  /** Says what is in force in the refusal: "the limit is still 32768 MB". */
  stillPhrase?: (value: number, unit: string) => string;
  onCommit: (value: number) => void;
  /** Placed beside the field (the stepper's buttons). */
  before?: ReactNode;
  after?: ReactNode;
  width?: string;
}

/** The range a field accepts, in words. */
export function rangeText(min: number, max: number | undefined, unit: string): string {
  const fmt = (n: number): string => `${String(n)} ${unit}`;
  return max === undefined ? `${fmt(min)} or more` : `${String(min)} to ${fmt(max)}`;
}

/**
 * The value a number field holds while it is typed in, and its refusal. A whole number in range saves on Enter
 * or blur; anything else is refused, never written, and the field keeps the typed text. Escape puts the saved
 * value back. The dialog leaves Escape to a field that is being edited (`data-editing`).
 */
export function useNumberDraft({
  settingId,
  value,
  min,
  max,
  unit,
  stillPhrase,
  onCommit,
}: Pick<NumberSettingProps, 'settingId' | 'value' | 'min' | 'max' | 'unit' | 'stillPhrase' | 'onCommit'>) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { reportInvalid } = useContext(RowContext);
  useEffect(() => {
    reportInvalid(settingId, error != null);
  }, [error, reportInvalid, settingId]);
  useEffect(() => () => reportInvalid(settingId, false), [reportInvalid, settingId]);

  const revert = (): void => {
    setDraft(null);
    setError(null);
  };
  const commit = (): void => {
    if (draft === null) return;
    const text = draft.trim();
    const n = Number(text);
    if (text !== '' && Number.isInteger(n) && n === value) return revert();
    if (text === '' || !Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
      const still = stillPhrase ? stillPhrase(value, unit) : `it is still ${String(value)} ${unit}`;
      setError(`Enter a whole number, ${rangeText(min, max, unit)}. Not saved; ${still}.`);
      return;
    }
    revert();
    onCommit(n);
  };
  return { draft, error, setDraft: (t: string) => setDraft(t), commit, revert, shown: draft ?? String(value) };
}

/** The field and the refusal message, which the row shows under its description. */
export function NumberField({
  ids,
  draft,
  width = 'w-[96px]',
  before,
  after,
  unit,
}: {
  ids: RowIds;
  draft: ReturnType<typeof useNumberDraft>;
  width?: string;
  before?: ReactNode;
  after?: ReactNode;
  unit: string;
}): JSX.Element {
  const errorId = `${ids.descriptionId}-error`;
  return (
    <span className="flex items-center gap-[8px]">
      {before}
      <input
        type="text"
        inputMode="numeric"
        aria-labelledby={ids.nameId}
        aria-describedby={draft.error ? `${errorId} ${ids.descriptionId}` : ids.descriptionId}
        aria-invalid={draft.error ? true : undefined}
        data-editing={draft.draft !== null || undefined}
        value={draft.shown}
        onChange={(e) => draft.setDraft(e.target.value)}
        onBlur={draft.commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            draft.commit();
          } else if (e.key === 'Escape' && draft.draft !== null) {
            e.preventDefault();
            draft.revert();
          }
        }}
        className={cn(
          'h-[28px] rounded border bg-panel px-[8px] text-right text-[12px] tabular-nums text-fg outline-none focus-ring',
          draft.error ? 'border-removed' : 'border-control-edge hover:border-accent',
          width,
        )}
      />
      {after}
      <span className="min-w-[48px] text-[12px] text-dim">{unit}</span>
    </span>
  );
}

/** A refusal message under a row's description. */
export function FieldError({ ids, message }: { ids: RowIds; message: string | null }): JSX.Element | null {
  if (!message) return null;
  return (
    <p id={`${ids.descriptionId}-error`} role="alert" className="mt-[4px] text-[12px] text-removed">
      {message}
    </p>
  );
}

/** A number setting row: the field on the right, its refusal under the description. */
export function NumberSettingRow({
  id,
  value,
  min,
  max,
  unit,
  stillPhrase,
  onCommit,
  width,
}: {
  id: string;
  value: number;
  min: number;
  max?: number;
  unit: string;
  stillPhrase?: (value: number, unit: string) => string;
  onCommit: (value: number) => void;
  width?: string;
}): JSX.Element {
  const draft = useNumberDraft({
    settingId: id,
    value,
    min,
    unit,
    onCommit,
    ...(max !== undefined ? { max } : {}),
    ...(stillPhrase ? { stillPhrase } : {}),
  });
  return (
    <SettingRow id={id} below={(ids) => <FieldError ids={ids} message={draft.error} />}>
      {(ids) => <NumberField ids={ids} draft={draft} unit={unit} {...(width ? { width } : {})} />}
    </SettingRow>
  );
}

/**
 * The font size stepper: minus and plus in 1 px steps over 10 to 24 px, and the field. A stored size outside
 * that range (the file accepts 8 to 32) is shown as it is, and the buttons step from it toward the range.
 */
export const FONT_STEP_MIN = 10;
export const FONT_STEP_MAX = 24;

export function FontSizeRow(): JSX.Element {
  const fontSize = useSettingsStore((s) => s.settings.fontSize);
  const set = useSettingsStore((s) => s.set);
  const draft = useNumberDraft({
    settingId: 'fontSize',
    value: fontSize,
    min: FONT_STEP_MIN,
    max: FONT_STEP_MAX,
    unit: 'px',
    stillPhrase: (v) => `the size is still ${String(v)} px`,
    onCommit: (n) => void set({ fontSize: n }),
  });
  const step = (delta: number): void => {
    draft.revert();
    void set({ fontSize: fontSize + delta });
  };
  return (
    <SettingRow id="fontSize" below={(ids) => <FieldError ids={ids} message={draft.error} />}>
      {(rowIds) => (
          <NumberField
            ids={rowIds}
            draft={draft}
            unit="px"
            width="w-[56px]"
            before={
              <Button
                size="md"
                className="w-[28px] px-0"
                aria-label="Smaller font"
                disabled={fontSize <= FONT_STEP_MIN}
                onClick={() => step(-1)}
              >
                <MinusIcon size={12} />
              </Button>
            }
            after={
              <Button
                size="md"
                className="w-[28px] px-0"
                aria-label="Larger font"
                disabled={fontSize >= FONT_STEP_MAX}
                onClick={() => step(1)}
              >
                <PlusIcon size={12} />
              </Button>
            }
          />
      )}
    </SettingRow>
  );
}
