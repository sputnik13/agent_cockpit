import { useState } from 'react';
import { HARNESS_LABELS, isConsentRequired } from '@shared/agent/types';
import { claudeSdkStateOf, isClaudeSdkRequired, withoutSdkCode } from '@shared/agent/claudeSdk';
import { ClaudeSdkAction } from './ClaudeSdkAction';
import { agentCockpit } from '../providerClient';
import { Button } from '../ui';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { useHarnessStore } from './harnessStore';
import { useAgentPanesStore } from './agentPanesStore';
import { ipcErrorText } from '../providerClient/ipcError';

const RESUME_ID = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * An agent pane whose session is gone (the daemon still holds its place; main reported it `ended`). It stays
 * where it is, shown as ended, and is removed only when the user closes it. The daemon stores no harness,
 * directory or session id for an agent pane; main keeps them for each placed agent and reports them with the
 * ended pane (`resume`), so Resume survives an app restart and a helper loss. Failing that, what this renderer
 * still knows about the tab (`harnessStore`) is used; with neither the pane says so and offers only Close.
 *
 * Resume starts a NEW session that resumes the harness's own session as a split of this pane, then closes this
 * one, and only once that close succeeded does the new session take this tab's place in the strip. A close that
 * fails leaves both tabs (the new one added at the end) and says why, so the strip is never half switched.
 * `agent:start` re-checks consent for the directory in main. The resume names no approval: main starts it at the
 * level it recorded for that harness session (never one this renderer names), and a new session at the Preferences
 * default.
 *
 * A harness reports its session id before any turn, and resuming a session that never had a turn finds no
 * conversation. So Resume is the primary action only when main saw a turn in it (`resume.conversed`); otherwise
 * the pane offers to start a new session in its place (the same split, close and swap, without `resume`) and
 * keeps "Try to resume" as a secondary action when there is a session id at all.
 */
export function EndedAgentBody({ projectId, agentId }: { projectId: string; agentId: string }): JSX.Element {
  const tab = useHarnessStore((s) => s.byProject[projectId]?.tabs.find((t) => t.agentId === agentId));
  const entry = useAgentPanesStore((s) => s.byProject[projectId]?.panes.find((p) => p.agentId === agentId));
  const paneId = entry?.paneId;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kept = entry?.resume;
  const harness = kept?.harness ?? tab?.harness ?? null;
  const cwd = kept?.cwd ?? tab?.cwd;
  const sessionId = kept?.sessionId ?? tab?.sessionId ?? null;
  const canStart = !!harness && !!cwd && !!paneId;
  const canResume = canStart && !!sessionId && RESUME_ID.test(sessionId);
  // Only main can tell that the session had a turn; without that, resuming may find no conversation.
  const conversed = canResume && kept?.conversed === true;

  /** Start a session in this pane's place: resuming `resumeId`, or a new one. */
  const replace = (resumeId: string | null): void => {
    if (!canStart || busy || !harness || !cwd || !paneId) return;
    setBusy(true);
    setError(null);
    void (async () => {
      const title = tab?.title ?? HARNESS_LABELS[harness];
      const newId = await agentCockpit.agent.start({
        projectId,
        cwd,
        harness,
        ...(resumeId ? { resume: resumeId } : {}),
        title,
        replaceAgentId: agentId,
        place: { paneId, direction: 'horizontal' },
      });
      if (newId === agentId) return;
      const next = { agentId: newId, title, harness, sessionId: resumeId, cwd };
      try {
        await agentCockpit.agent.close({ projectId, agentId });
      } catch (e) {
        // The ended pane stays; the resumed session is still shown (its own tab), never lost.
        useHarnessStore.getState().addTab(projectId, next, true);
        useWorkspaceTabsStore.getState().setActive(projectId, `agent:${newId}`);
        throw e;
      }
      // Together, in one turn: the new session takes the old tab's place, its selection and the user's name for it.
      const name = tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId)[`agent:${agentId}`];
      if (name) useTerminalTabLabelsStore.getState().rename(projectId, `agent:${newId}`, name);
      useHarnessStore.getState().replaceTab(projectId, agentId, next);
      useWorkspaceTabsStore.getState().replaceKey(projectId, `agent:${agentId}`, `agent:${newId}`);
    })()
      .catch((e: unknown) =>
        setError(isConsentRequired(e) ? 'This directory is not approved for this agent.' : ipcErrorText(e)),
      )
      .finally(() => setBusy(false));
  };

  const close = (): void => {
    setBusy(true);
    setError(null);
    void agentCockpit.agent
      .close({ projectId, agentId })
      .then(() => useHarnessStore.getState().removeTab(projectId, agentId))
      .catch((e: unknown) => setError(ipcErrorText(e)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="agent-font flex h-full min-h-0 flex-col items-center justify-center gap-2 p-4 text-[length:calc(var(--mono-size)*0.92)]" data-agent-ended-pane={agentId}>
      <div className="text-[length:calc(var(--mono-size)*1.08)] text-fg">This agent session ended</div>
      <div className="max-w-md text-center text-dim">
        {conversed
          ? 'Its session is gone. The harness can resume the conversation here.'
          : canResume
            ? 'Its session is gone. The app saw no conversation in it, so the harness may find nothing to resume. A new session can start here instead.'
            : canStart
              ? 'Its session is gone and there is no conversation to resume. A new session can start here.'
              : 'Its session is gone and the app has nothing to resume it from. Close the pane to remove it.'}
      </div>
      {error ? (
        <div role="alert" className="text-removed">
          {withoutSdkCode(error)}
        </div>
      ) : null}
      {/* Anthropic's SDK is missing: Install asks in main's own dialog; the action above can then be pressed again. */}
      {error && harness === 'claude' && isClaudeSdkRequired(error) ? (
        <ClaudeSdkAction state={claudeSdkStateOf(error)} onInstalled={() => setError(null)} />
      ) : null}
      <div className="flex gap-2">
        {conversed ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => replace(sessionId)}>
            {busy ? 'Resuming…' : 'Resume session'}
          </Button>
        ) : canStart ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => replace(null)}>
            {busy ? 'Starting…' : 'Start a new session here'}
          </Button>
        ) : null}
        {canResume && !conversed ? (
          <Button size="sm" disabled={busy} onClick={() => replace(sessionId)}>
            Try to resume
          </Button>
        ) : null}
        <Button size="sm" disabled={busy} onClick={close}>
          Close pane
        </Button>
      </div>
    </div>
  );
}
