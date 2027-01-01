/**
 * The message composer: one card (the 8px radius) holding the prompt, with the session pickers (menus, see
 * SessionPickers), usage (the parts the harness config names), plan limits and the send / interrupt buttons as
 * quiet chrome along its bottom edge, the key hint on a line under it, and the slash-command list floating above
 * it. It keeps the transcript's reading width. Presentational: the pane owns the draft, the key handling and every
 * command it sends.
 */
import {
  useLayoutEffect,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react';
import type { AgentView } from '@shared/agent/fold';
import type { UsageShown } from '@shared/agent/limitItems';
import type { RestartBlocker } from '@shared/agent/restartGate';
import type { AgentCommand, AgentModel, AgentSetting } from '@shared/agent/types';
import { Button, cn, IconButton } from '../ui';
import { AlertIcon, ArrowUpIcon, ImageIcon, ShieldIcon, StopIcon } from '../ui/icons';
import { ModelPicker, SettingPicker } from './SessionPickers';
import { UsageMeter } from './Transcript';

/** Tallest the prompt grows before it scrolls. */
const MAX_PROMPT_PX = 220;

/**
 * The width the transcript, the request cards and the composer share: the whole pane, with no maximum. A cap
 * (760px, centred) was tried in UX revamp package 10 and removed: the pane should use the window it is given.
 */
export const READING_WIDTH = 'w-full';

/** What the composer draws for the message box's command-line keys (see `useComposerKeys`). */
export interface ComposerKeysUi {
  /** The key set in force, for the button: "Keys: readline". */
  keySet: 'readline' | 'system';
  onOpenSheet: () => void;
  /** "Draft set aside · Down to restore", "Kill 2 of 5", or null. */
  status: string | null;
  /** The search row, at the top of the card, while a search is open. */
  searchRow?: ReactNode;
  /** The match the box shows read-only while the search is open (null: the draft). */
  preview: string | null;
  /** The search's keys for the hint line, in this platform's notation. */
  searchHints?: { older: string; newer: string };
}

/** A key name in the composer's hint line. */
function Key({ children }: { children: ReactNode }): JSX.Element {
  return <kbd className="rounded-sm border border-edge-strong bg-panel-2 px-1 font-[inherit] text-fg">{children}</kbd>;
}

export function Composer({
  promptRef,
  name,
  draft,
  onDraft,
  onKeyDown,
  matches,
  selected,
  pickedRef,
  onPick,
  canSend,
  busy,
  onSend,
  onInterrupt,
  models,
  currentModel,
  onModel,
  settings,
  onSetting,
  restartBlocker = null,
  settingsLocked = null,
  usage,
  usageShown,
  limits,
  error,
  note,
  goal,
  queued,
  images,
  confirm,
  shellHint,
  mentions,
  mentionHint,
  sendNowHint,
  keys,
}: {
  promptRef: MutableRefObject<HTMLTextAreaElement | null>;
  name: string;
  draft: string;
  onDraft: (text: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  matches: AgentCommand[];
  selected: number;
  pickedRef: RefObject<HTMLLIElement>;
  onPick: (name: string) => void;
  canSend: boolean;
  busy: boolean;
  onSend: () => void;
  onInterrupt: () => void;
  models: AgentModel[];
  currentModel: string | null;
  onModel: (id: string) => void;
  /** Effort, speed, permission mode and the like, as the harness offers them now. */
  settings: AgentSetting[];
  /**
   * `confirmed`: the user picked this dangerous choice in the picker. The selection is the confirm (the
   * user's decision: no extra step); main still refuses a dangerous value that does not carry it.
   */
  onSetting: (id: string, value: string, confirmed?: boolean) => void;
  /**
   * What keeps the session from being restarted now (`restartBlocker`), or null: a choice that restarts the harness
   * (agy's Skip permissions, Pi's tools) is shown disabled with the reason meanwhile.
   */
  restartBlocker?: RestartBlocker | null;
  /** Why the model and setting pickers take no change now (main is restarting the session), or null. */
  settingsLocked?: string | null;
  usage: AgentView['usage'];
  /** Which parts of the usage meter the harness config asks for (both when it has none for this harness). */
  usageShown?: UsageShown;
  /**
   * The plan usage limits the user's harness config names, drawn in the bar after the usage meter (nothing when
   * absent). They narrow before the controls do.
   */
  limits?: ReactNode;
  error: string | null;
  note: string | null;
  /** The thread's goal, at the very top of the card (nothing when there is none). */
  goal?: ReactNode;
  /** The queued messages, at the top of the card under the goal (nothing when none are waiting). */
  queued?: ReactNode;
  /**
   * Images in a prompt, only where the session takes them: the attached images (above the message box), the attach
   * button (main's picker), and what a paste into the box or a drop on the card carries. Absent: none of it.
   */
  images?: {
    attached: ReactNode;
    count: number;
    /** Absent: the model in use takes no images now (what is attached can still be removed). */
    onPick?: () => void;
    onFiles: (files: DataTransfer | null) => boolean;
  };
  /** A confirm the pane asks before it runs what was typed (a `!command`), right above the card. */
  confirm?: ReactNode;
  /** The session runs a typed `!command` (after a confirm): the key line says so. */
  shellHint?: boolean;
  /** The `@` file list, drawn where the command list is when that one is closed (nothing when absent). */
  mentions?: ReactNode;
  /** The session offers `@` file mentions: the hint line says so. */
  mentionHint?: boolean;
  /** A turn runs in a session that steers: the key (⌘Enter, Ctrl+Enter) that sends the typed text into it now. */
  sendNowHint?: string;
  /**
   * The message box's command-line keys (composerKeys/): the open search row and the match the box previews read-only
   * meanwhile, the quiet status line under the box, and the "Keys" button that opens the cheat sheet.
   */
  keys?: ComposerKeysUi;
}): JSX.Element {
  const [dropping, setDropping] = useState(false);
  const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    // Only a paste of files alone is taken: one that also carries text (a copy from an editor or a page often holds
    // both) pastes its text as it always did, and so does every paste in a session that takes no images.
    const data = e.clipboardData;
    if (!images || !data?.files.length || Array.from(data.types ?? []).includes('text/plain') || data.getData('text/plain')) return;
    if (images.onFiles(data)) e.preventDefault();
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!images || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDropping(true);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    setDropping(false);
    if (!images || !hasFiles(e)) return;
    e.preventDefault();
    images.onFiles(e.dataTransfer);
  };
  // Grow with the text up to a cap; the browser measures, so a narrow pane wraps sooner.
  useLayoutEffect(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, MAX_PROMPT_PX)}px`;
  }, [draft, promptRef, keys?.preview]);
  const preview = keys?.preview ?? null;
  const searching = !!keys?.searchRow;

  return (
    <div className="shrink-0 px-6 pb-3 pt-1">
      {/* Its own container: the bar's parts give way by the message box's width, which the reading width caps. */}
      <div className={cn(READING_WIDTH, '@container')}>
        {error ? (
          <div role="alert" className="mb-1.5 flex items-start gap-1.5 break-words text-[length:calc(var(--mono-size)*0.92)] text-removed">
            <AlertIcon className="mt-0.5" />
            <span className="min-w-0">{error}</span>
          </div>
        ) : null}
        {note ? <div className="mb-1.5 break-words text-[length:calc(var(--mono-size)*0.92)] text-dim">{note}</div> : null}
        {confirm}
        <div className="relative">
          {matches.length > 0 ? (
            <ul
              role="listbox"
              aria-label="Commands and skills"
              className="absolute inset-x-0 bottom-full z-10 mb-1.5 max-h-48 overflow-y-auto rounded-lg border border-edge-strong bg-panel p-1 text-[length:calc(var(--mono-size)*0.92)] elevation-menu"
            >
              {matches.map((c, i) => (
                <li
                  key={c.name}
                  ref={i === selected ? pickedRef : undefined}
                  role="option"
                  aria-selected={i === selected}
                  title={[c.description, c.hint, c.refused].filter(Boolean).join('\n')}
                  {...(c.refused ? { 'aria-disabled': true } : {})}
                  className={cn(
                    'flex cursor-pointer items-baseline gap-2 rounded-sm px-2 py-1',
                    i === selected ? 'bg-accent/20 text-fg' : 'hover:bg-elev',
                    c.refused && 'opacity-70',
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onPick(c.name);
                  }}
                >
                  <span className={cn('shrink-0 font-mono', c.refused ? 'text-dim line-through' : 'text-accent')}>
                    /{c.name}
                    {c.argumentHint ? <span className="text-dim"> {c.argumentHint}</span> : null}
                  </span>
                  <span className="min-w-0 truncate text-dim">{c.description}</span>
                  {/* What it costs or risks (agy's `/swarm`, `/schedule`, `/learn`), or why the pane does not run it. */}
                  {c.refused ? (
                    <span className="ml-auto shrink-0 text-warn" data-agent-command-refused>
                      not run from the pane
                    </span>
                  ) : c.hint ? (
                    <span className="ml-auto max-w-[45%] shrink-0 truncate text-warn" data-agent-command-hint>
                      {c.hint}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            mentions
          )}
          <div
            className={cn(
              'rounded-lg border border-control-edge bg-panel transition-colors focus-within:border-accent',
              dropping && 'border-accent bg-accent/5',
            )}
            data-agent-composer
            {...(images
              ? { onDragOver, onDragLeave: () => setDropping(false), onDrop }
              : {})}
          >
            {goal}
            {keys?.searchRow}
            {queued}
            {images?.attached}
            <textarea
              ref={promptRef}
              value={preview ?? draft}
              rows={2}
              aria-label={`Message to ${name}`}
              placeholder={`Message ${name}…  / for commands`}
              data-composer-input=""
              {...(preview !== null ? { readOnly: true, 'aria-readonly': true, 'data-composer-preview': '' } : {})}
              className={cn(
                'block w-full resize-none px-3 pb-1 pt-2.5 text-[length:var(--mono-size)] leading-5 text-fg outline-none placeholder:text-dim',
                // A read-only preview of the search's match: drawn recessed, at normal text contrast.
                preview !== null ? 'bg-bg' : 'bg-transparent',
              )}
              style={{ maxHeight: MAX_PROMPT_PX }}
              onChange={(e) => onDraft(e.target.value)}
              onKeyDown={onKeyDown}
              {...(images ? { onPaste } : {})}
            />
            <div className="flex min-w-0 items-center gap-2 px-2 pb-2">
              {models.length > 0 ? <ModelPicker models={models} current={currentModel} harness={name} onPick={onModel} locked={settingsLocked} /> : null}
              {settings.map((st) => {
                const tone = st.choices.find((c) => c.id === st.current)?.tone;
                return (
                  <span key={st.id} className="inline-flex min-w-0 shrink items-center">
                    {tone ? (
                      <span
                        className={cn(
                          'mr-0.5 inline-flex shrink-0 items-center gap-0.5 rounded-sm border px-1 text-[length:calc(var(--mono-size)*0.77)] leading-4',
                          tone === 'danger' ? 'border-warn/60 text-warn' : 'border-edge text-dim',
                        )}
                        data-agent-setting-tone={tone}
                        title={tone === 'danger' ? 'Runs tools without your approval or without a sandbox' : 'Not the default'}
                      >
                        {tone === 'danger' ? <AlertIcon size={10} /> : <ShieldIcon size={10} />}
                        {tone === 'danger' ? 'unsafe' : 'changed'}
                      </span>
                    ) : null}
                    <SettingPicker
                      setting={st}
                      harness={name}
                      blocker={restartBlocker}
                      locked={settingsLocked}
                      onPick={(value, confirmed) => onSetting(st.id, value, confirmed || undefined)}
                    />
                  </span>
                );
              })}
              {usage ? <UsageMeter usage={usage} {...(usageShown ? { show: usageShown } : {})} /> : null}
              {limits}
              <span className="ml-auto flex shrink-0 items-center gap-1.5">
                {images?.onPick ? (
                  <IconButton size="sm" label="Attach images (PNG, JPEG, GIF, WebP); paste or drop them here too" onClick={images.onPick} data-agent-attach-image>
                    <ImageIcon size={13} />
                  </IconButton>
                ) : null}
                {busy ? (
                  <Button size="sm" aria-label="Interrupt" title="Interrupt the current turn" onClick={onInterrupt}>
                    <StopIcon size={12} />
                    <span aria-hidden className="@max-lg:hidden">
                      Interrupt
                    </span>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  aria-label="Send"
                  title={
                    canSend
                      ? sendNowHint
                        ? `Send (Enter queues it; ${sendNowHint} adds it and every queued message to the running turn)`
                        : 'Send (Enter)'
                      : images?.count
                        ? 'Type a message to send with the images'
                        : 'Type a message to send'
                  }
                  {...(sendNowHint ? { 'aria-keyshortcuts': sendNowHint === '⌘Enter' ? 'Meta+Enter' : 'Control+Enter' } : {})}
                  disabled={!canSend}
                  onClick={onSend}
                >
                  <ArrowUpIcon size={12} />
                  <span aria-hidden className="@max-lg:hidden">
                    Send
                  </span>
                </Button>
              </span>
            </div>
          </div>
        </div>
        {/*
          The keys, on a line of their own under the card: at the reading width the bar is already full with the
          pickers, usage and buttons. A narrow pane drops the hint text; the status note and the Keys button stay.
        */}
        <div className="mt-1 flex min-w-0 items-baseline gap-2 px-1 text-[length:calc(var(--mono-size)*0.77)] text-dim">
          <span role="status" className="min-w-0 truncate" data-composer-status>
            {keys?.status ?? ''}
          </span>
          <span className="ml-auto text-right @max-lg:hidden" aria-hidden data-agent-send-hint>
            {searching && keys?.searchHints ? (
              <>
                <Key>{keys.searchHints.older}</Key> older · <Key>{keys.searchHints.newer}</Key> newer · <Key>Enter</Key> to use ·{' '}
                <Key>Esc</Key> to cancel
              </>
            ) : (
              <>
                <Key>Enter</Key> send · {sendNowHint ? (
                  <>
                    <Key>{sendNowHint}</Key> send now ·{' '}
                  </>
                ) : null}
                <Key>Shift+Enter</Key> new line · <Key>/</Key> commands
                {shellHint ? (
                  <>
                    {' '}
                    · <Key>!</Key> shell command
                  </>
                ) : null}
                {mentionHint ? (
                  <>
                    {' '}
                    · <Key>@</Key> files
                  </>
                ) : null}
              </>
            )}
          </span>
          {keys ? (
            <button
              type="button"
              className="shrink-0 rounded-sm px-1 text-dim underline-offset-2 hover:text-fg hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent @max-lg:ml-auto"
              aria-label={`Composer keys: ${keys.keySet}`}
              title="The message box's keys (F1)"
              onClick={keys.onOpenSheet}
              data-composer-keys-button
            >
              <span className="@max-lg:hidden">Keys: {keys.keySet}</span>
              <span aria-hidden className="hidden @max-lg:inline">
                Keys
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
