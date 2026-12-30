import { AGY_CONSENT_TEXT } from '@shared/agent/agy';
import { GROK_CONSENT_TEXT } from '@shared/agent/grok';
import { HARNESS_LABELS, type HarnessId } from '@shared/agent/types';

/**
 * What starting a session approves. Shown inside a new agent tab the first time a
 * directory is used for a harness, and inside the options dialog for a directory without
 * a recorded approval. The same wording in both places.
 */
export function ConsentDisclosure({ harness }: { harness: HarnessId }): JSX.Element {
  // Pi is a writer with no approval step and no sandbox: what approving a directory means is its own text.
  if (harness === 'pi') {
    return (
      <p className="text-xs text-dim" data-consent-disclosure>
        Starting Pi in a directory approves it. Pi does not ask before it uses a tool and has no sandbox: it edits files
        and runs shell commands on this host, and you see each command when it starts, not before. You can switch a
        session to read-only tools in its permission picker. Your own Pi extensions, skills and settings load as they do
        in a terminal; extensions are your code and are not limited by the tool choice. Instruction files in this
        directory (AGENTS.md, CLAUDE.md) are read into the conversation even if you have not trusted the directory in Pi.
        A project setting can choose where Pi stores the session file. What Pi reads is sent to the model provider you
        configured in Pi. The session is not resource-limited. It keeps running when the app quits or disconnects;
        closing its tab ends it. The approval is remembered by this app for this directory and agent, and you can remove
        it in Settings.
      </p>
    );
  }
  // agy runs with the account's full access and loads (and starts) what the directory carries for it with no question
  // (docs/design/agent-pane-controls.md "Consent", revised after P0's probes AP12 to AP14).
  if (harness === 'agy') {
    return (
      <p className="text-xs text-dim" data-consent-disclosure>
        {AGY_CONSENT_TEXT}
      </p>
    );
  }
  // One approval covers grok's agent tab and its terminal UI, so one text is shown and says what holds in each.
  if (harness === 'grok') {
    return (
      <p className="text-xs text-dim" data-consent-disclosure>
        {GROK_CONSENT_TEXT.join(' ')}
      </p>
    );
  }
  return (
    <p className="text-xs text-dim" data-consent-disclosure>
      Starting {HARNESS_LABELS[harness]} in a directory approves it: its project settings, hooks, plugins and MCP servers
      load with your own, without a further prompt, except servers you have rejected. Hooks and helper commands run,
      settings can change which account or API key is used, and tools your rules allow may run without asking. Codex does
      not load the project config of a directory you marked untrusted. The session is not resource-limited. It keeps
      running when the app quits or disconnects; closing its tab ends it. The approval is remembered by this app for
      this directory and agent, and you can remove it in Settings.
    </p>
  );
}
