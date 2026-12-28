/**
 * Anthropic's Claude Agent SDK is not shipped with the app: main downloads it, once the user agreed, into the app's
 * own profile (`userData/sdk/<version>`) and loads it from there (docs/design/agent-pane-controls.md "Claude Agent
 * SDK download"). What main and the renderer share of that: the state, the refusal code a start carries, and the text.
 */

/** Why a download did not install the SDK. */
export type ClaudeSdkFailure =
  /** The npm registry could not be reached (no connection, a name that does not resolve, a timeout). */
  | 'offline'
  /** The download stopped part way. */
  | 'interrupted'
  /** The registry answered with an error status. */
  | 'http'
  /** The bytes are not the ones the app pins, or not the ones the registry publishes. */
  | 'integrity'
  /** What arrived is refused: a redirect off the registry, an entry outside the package, a link, too large. */
  | 'refused'
  /** The disk (or the user's quota) is full. */
  | 'disk-full'
  | 'failed';

export type ClaudeSdkState =
  | { status: 'installed' }
  /** Not installed, and the user has not been asked for this version (or the answer is not known). */
  | { status: 'missing' }
  /** The user cancelled the download of this version (remembered): only Install asks again. */
  | { status: 'declined' }
  /** The last download in this run of the app failed. */
  | { status: 'failed'; kind: ClaudeSdkFailure; detail: string };

/** Anthropic's terms the SDK is under (named in the download dialog and the notices). */
export const CLAUDE_SDK_TERMS_URL = 'https://code.claude.com/docs/en/legal-and-compliance';

export const CLAUDE_SDK_NAME = "Anthropic's Claude Agent SDK";

/**
 * The code main puts at the start of the error a Claude start (or restore) throws while the SDK is not installed. The
 * message crosses IPC wrapped, so a consumer matches with {@link isClaudeSdkRequired}, never by equality.
 */
export const CLAUDE_SDK_REQUIRED = 'claude-sdk-required';

/** The short reason the launcher shows beside Claude while the SDK is not installed. */
export const SDK_NOT_INSTALLED = 'SDK not installed';

const FAILURE_TEXT: Record<ClaudeSdkFailure, string> = {
  offline: 'the npm registry could not be reached; check the connection and retry',
  interrupted: 'the download was interrupted; retry',
  http: 'the npm registry refused the download; retry later',
  integrity: 'the downloaded files did not match the expected checksum and were discarded',
  refused: 'the downloaded package was refused and discarded',
  'disk-full': 'there is not enough disk space; free some and retry',
  failed: 'the download failed; retry',
};

/** One sentence for the pane, the launcher and the refusal. */
export function claudeSdkStateText(state: ClaudeSdkState): string {
  switch (state.status) {
    case 'installed':
      return `${CLAUDE_SDK_NAME} is installed.`;
    case 'missing':
      return `Claude sessions need ${CLAUDE_SDK_NAME}, which is not installed yet.`;
    case 'declined':
      return `Claude sessions need ${CLAUDE_SDK_NAME}; its download was cancelled.`;
    case 'failed':
      return `${CLAUDE_SDK_NAME} was not installed: ${FAILURE_TEXT[state.kind]}${state.detail ? ` (${state.detail})` : ''}.`;
  }
}

/** The launcher's short reason beside Claude while the SDK is not installed. */
export function claudeSdkReason(state: ClaudeSdkState): string {
  if (state.status === 'declined') return `${SDK_NOT_INSTALLED}: download cancelled`;
  if (state.status === 'failed') return `${SDK_NOT_INSTALLED}: ${FAILURE_TEXT[state.kind]}`;
  return SDK_NOT_INSTALLED;
}

/** The error message of a start refused for the SDK: the code, the state in brackets, then the sentence. */
export function claudeSdkRequiredText(state: ClaudeSdkState): string {
  const tag = state.status === 'failed' ? `failed:${state.kind}` : state.status;
  return `${CLAUDE_SDK_REQUIRED}[${tag}]: ${claudeSdkStateText(state)}`;
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e ?? ''));

export function isClaudeSdkRequired(e: unknown): boolean {
  return text(e).includes(CLAUDE_SDK_REQUIRED);
}

const KINDS: readonly ClaudeSdkFailure[] = ['offline', 'interrupted', 'http', 'integrity', 'refused', 'disk-full', 'failed'];

/** The state a refusal names (missing when it names none it knows), or null when `e` is no SDK refusal. */
export function claudeSdkStateOf(e: unknown): ClaudeSdkState | null {
  const t = text(e);
  const m = new RegExp(`${CLAUDE_SDK_REQUIRED}\\[([a-z:-]+)\\]`).exec(t);
  if (!m) return t.includes(CLAUDE_SDK_REQUIRED) ? { status: 'missing' } : null;
  const tag = m[1]!;
  if (tag === 'declined') return { status: 'declined' };
  if (tag.startsWith('failed:')) {
    const kind = tag.slice('failed:'.length) as ClaudeSdkFailure;
    return { status: 'failed', kind: KINDS.includes(kind) ? kind : 'failed', detail: '' };
  }
  return { status: 'missing' };
}

/** An error or detail as the user reads it: the refusal code removed (the text after it is the sentence). */
export function withoutSdkCode(t: string): string {
  return t.replace(new RegExp(`${CLAUDE_SDK_REQUIRED}(\\[[a-z:-]+\\])?: ?`, 'g'), '');
}
