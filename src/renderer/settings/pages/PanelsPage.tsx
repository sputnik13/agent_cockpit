/** Panels: the Run panel, Changes, Content and Workgraph preferences. */
import {
  STRUCTURED_FOLD_MAX_MB_MAX,
  STRUCTURED_FOLD_MAX_MB_MIN,
  WORKGRAPH_COLUMNS_SOFT_CAP_MAX,
  WORKGRAPH_COLUMNS_SOFT_CAP_MIN,
  type ContentMode,
} from '@shared/settings';
import { useSettingsStore } from '../settingsStore';
import { NumberSettingRow } from '../SettingRow';
import { BoolRow, SelectRow, type RowComponents } from './rows';

/** `contentMode: null` (no remembered mode) is shown as Automatic. */
const AUTOMATIC = 'automatic';
const CONTENT_MODE_OPTIONS = [
  { value: AUTOMATIC, label: 'Automatic' },
  { value: 'diff', label: 'Diff' },
  { value: 'rendered', label: 'Rendered' },
  { value: 'raw', label: 'Raw' },
];

function ContentModeRow(): JSX.Element {
  const mode = useSettingsStore((s) => s.settings.contentMode);
  const set = useSettingsStore((s) => s.set);
  return (
    <SelectRow
      id="contentMode"
      value={mode ?? AUTOMATIC}
      options={CONTENT_MODE_OPTIONS}
      width="w-[140px]"
      onChange={(v) => void set({ contentMode: v === AUTOMATIC ? null : (v as ContentMode) })}
    />
  );
}

function FoldRow(): JSX.Element {
  const mb = useSettingsStore((s) => s.settings.structuredFoldMaxMb);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="structuredFoldMaxMb"
      value={mb}
      min={STRUCTURED_FOLD_MAX_MB_MIN}
      max={STRUCTURED_FOLD_MAX_MB_MAX}
      unit="MB"
      width="w-[72px]"
      onCommit={(n) => void set({ structuredFoldMaxMb: n })}
    />
  );
}

function ColumnsRow(): JSX.Element {
  const cap = useSettingsStore((s) => s.settings.workgraphColumnsSoftCap);
  const set = useSettingsStore((s) => s.set);
  return (
    <NumberSettingRow
      id="workgraphColumnsSoftCap"
      value={cap}
      min={WORKGRAPH_COLUMNS_SOFT_CAP_MIN}
      max={WORKGRAPH_COLUMNS_SOFT_CAP_MAX}
      unit="columns"
      width="w-[72px]"
      onCommit={(n) => void set({ workgraphColumnsSoftCap: n })}
    />
  );
}

export const PANELS_ROWS: RowComponents = {
  showRunPanel: () => <BoolRow id="showRunPanel" />,
  showAllChanges: () => <BoolRow id="showAllChanges" />,
  wrapLines: () => <BoolRow id="wrapLines" />,
  renderedDiffHighlighting: () => <BoolRow id="renderedDiffHighlighting" />,
  contentMode: ContentModeRow,
  structuredFoldMaxMb: FoldRow,
  workgraphColumnsSoftCap: ColumnsRow,
};
