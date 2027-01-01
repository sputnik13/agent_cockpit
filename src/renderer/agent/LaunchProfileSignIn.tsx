import { useEffect, useRef, useState } from 'react';
import type { LaunchProfileSelection, NamedProfileHarness, ProfileSignInStatus, ProfileTerminalInput } from '@shared/agent/launchProfiles';
import { HARNESS_LABELS } from '@shared/agent/types';
import { agentCockpit } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { Button, Dialog } from '../ui';
import { ProfileSignInTerminal } from './ProfileSignInTerminal';

/** Mounted only for the displayed signed-out profile. A change of project, host or profile cancels the old code. */
export function LaunchProfileSignIn({ projectId, hostId, hostName, selection, harness = 'codex', onSignedIn }: {
  projectId: string;
  hostId?: string;
  hostName: string;
  selection: LaunchProfileSelection;
  harness?: NamedProfileHarness;
  onSignedIn(): void;
}): JSX.Element {
  const [id, setId] = useState<string | null>(null);
  const [status, setStatus] = useState<ProfileSignInStatus | null>(null);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [terminalMode, setTerminalMode] = useState(false);
  const attempt = useRef<{ id?: string } | null>(null);
  const cancelButton = useRef<HTMLButtonElement | null>(null);
  const onDone = useRef(onSignedIn);
  onDone.current = onSignedIn;

  const release = (): void => {
    const current = attempt.current;
    attempt.current = null;
    if (current?.id) void agentCockpit.agent.cancelProfileSignIn(current.id).catch(() => undefined);
  };
  useEffect(() => release, []);

  const start = async (mode?: 'terminal'): Promise<void> => {
    if (attempt.current) return;
    const current: { id?: string } = {};
    attempt.current = current;
    setStatus({ state: 'starting' });
    setTerminalMode(mode === 'terminal');
    setBrowserError(null);
    try {
      const started = await (mode
        ? agentCockpit.agent.startProfileSignIn(projectId, hostId, selection, harness, mode)
        : agentCockpit.agent.startProfileSignIn(projectId, hostId, selection, harness));
      if (attempt.current !== current) {
        void agentCockpit.agent.cancelProfileSignIn(started).catch(() => undefined);
        return;
      }
      current.id = started;
      setId(started);
    } catch (err) {
      if (attempt.current !== current) return;
      release();
      setStatus({ state: 'failed', message: ipcErrorText(err) });
    }
  };

  useEffect(() => {
    if (!id) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async (): Promise<void> => {
      try {
        const next = await agentCockpit.agent.profileSignInStatus(id);
        if (!active || attempt.current?.id !== id) return;
        setStatus(next);
        if (next.state !== 'complete' && next.state !== 'failed') timer = setTimeout(() => void read(), next.state === 'terminal' ? 100 : 1000);
        else {
          release();
          setId(null);
          if (next.state === 'complete') onDone.current();
        }
      } catch (err) {
        if (!active || attempt.current?.id !== id) return;
        release();
        setId(null);
        setStatus({ state: 'failed', message: ipcErrorText(err) });
      }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [id]);

  const provider = harness === 'claude' ? 'Claude' : harness === 'grok' ? 'Grok Build' : harness === 'agy' ? 'Google' : 'ChatGPT';
  const codeLabel = `One-time code from ${provider}`;
  const busy = status !== null && status.state !== 'complete' && status.state !== 'failed';
  const supportsTerminal = typeof agentCockpit.agent.sendProfileTerminalInput === 'function';
  const terminalLabel = `${HARNESS_LABELS[harness]} sign-in terminal`;
  const cancel = (): void => {
    release();
    setId(null);
    setStatus(null);
    setBrowserError(null);
    setInput('');
  };
  const sendTerminalInput = (input: ProfileTerminalInput): void => {
    if (!id || status?.state !== 'terminal') return;
    void agentCockpit.agent.sendProfileTerminalInput(id, input).catch((err: unknown) => {
      if (attempt.current?.id === id) setBrowserError(ipcErrorText(err));
    });
  };
  const openPage = (): void => {
    if (!id) return;
    setBrowserError(null);
    void agentCockpit.agent.openProfileSignInPage(id).catch((err: unknown) => setBrowserError(ipcErrorText(err)));
  };
  const submit = async (): Promise<void> => {
    if (!id || !input.trim() || status?.state !== 'awaiting-code') return;
    const code = input.trim();
    setInput('');
    setBrowserError(null);
    setStatus({ state: 'submitting' });
    try {
      await agentCockpit.agent.submitProfileSignInCode(id, code);
    } catch (err) {
      if (attempt.current?.id !== id) return;
      setBrowserError(ipcErrorText(err));
      setStatus({ state: 'awaiting-code' });
    }
  };
  return (
    <div className="flex flex-col gap-[6px]" aria-label={`${HARNESS_LABELS[harness]} sign-in`}>
      <div className="flex flex-wrap items-center gap-[8px]">
        <span className="text-dim">Sign in with {provider} for this profile on {hostName}.</span>
        {busy ? <Button size="sm" variant="ghost" onClick={cancel}>Cancel sign-in</Button>
          : <Button size="sm" onClick={() => void start()}>Sign in with {provider}</Button>}
        {!busy && supportsTerminal ? <Button size="sm" onClick={() => void start('terminal')}>Sign in in terminal</Button> : null}
      </div>
      {status?.state === 'starting' && !terminalMode ? <span className="text-dim" role="status">
        {harness === 'codex' || harness === 'pi' ? 'Requesting a device code…' : 'Preparing browser sign-in…'}
      </span> : null}
      <Dialog
        open={terminalMode && busy}
        onOpenChange={(open) => { if (!open) cancel(); }}
        title={terminalLabel}
        size="wide"
        className="h-[min(86vh,720px)] w-[min(94vw,1120px)]"
        bodyClassName="flex flex-col gap-2 overflow-hidden p-3"
        onEscapeKeyDown={(event) => {
          if (document.activeElement?.closest('[data-profile-sign-in-terminal]')) event.preventDefault();
        }}
        footer={<>
          {status?.state === 'terminal' && status.canOpenBrowser ? <Button onClick={openPage}>Open {provider} sign-in page</Button> : null}
          <Button ref={cancelButton} onClick={cancel}>Cancel sign-in</Button>
        </>}
      >
        <p className="shrink-0 text-dim">
          {selection.expected?.key} on {hostName}.{' '}
          {harness === 'pi' ? 'Run /login and select ChatGPT Codex.' : 'Follow the terminal prompts.'}{' '}
          Exit the CLI if it stays open. F6 moves focus to Cancel sign-in.
        </p>
        {status?.state === 'starting' ? <span className="text-dim" role="status">Opening the sign-in terminal…</span> : null}
        {status?.state === 'terminal' ? (
          <ProfileSignInTerminal label={terminalLabel} chunks={status.chunks} send={sendTerminalInput} leave={() => cancelButton.current?.focus()} />
        ) : null}
        {terminalMode && browserError ? <span role="alert" className="shrink-0 text-removed">{browserError}</span> : null}
      </Dialog>
      {status?.state === 'pending' ? <div className="flex flex-wrap items-center gap-[8px]">
        <Button size="sm" onClick={openPage}>Open ChatGPT sign-in page</Button>
        <span>Enter code <code className="select-all rounded border border-edge px-[4px] font-mono" aria-label="Device code">{status.code}</code></span>
      </div> : null}
      {status?.state === 'awaiting-code' ? <div className="flex flex-wrap items-center gap-[8px]">
        <Button size="sm" onClick={openPage}>Open {provider} sign-in page</Button>
        <input
          type="password"
          aria-label={codeLabel}
          className="min-h-[28px] rounded border border-control-edge bg-panel px-[8px] text-fg"
          placeholder={codeLabel}
          autoComplete="off"
          value={input}
          maxLength={2048}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              void submit();
            }
          }}
        />
        <Button size="sm" disabled={!input.trim()} onClick={() => void submit()}>Submit code</Button>
      </div> : null}
      {status?.state === 'submitting' ? <span className="text-dim" role="status">Checking sign-in…</span> : null}
      {status?.state === 'awaiting-browser' ? <div className="flex flex-wrap items-center gap-[8px]">
        <Button size="sm" onClick={openPage}>Open Grok Build sign-in page</Button>
        <span role="status">Waiting for browser sign-in…</span>
      </div> : null}
      {status?.state === 'failed' ? <span role="alert" className="text-removed">{status.message}</span> : null}
      {!terminalMode && browserError ? <span role="alert" className="text-removed">{browserError}</span> : null}
    </div>
  );
}
