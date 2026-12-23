/**
 * Identity of an OUTER Claude Code, Codex or Pi session (present when the app, or the
 * terminal server, was started from inside one). They are not credentials; left
 * in place they would make a pane's session behave as a child of that session.
 */
export const OUTER_SESSION_ENV = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID',
  // What Pi sets for the commands its tools run (its own session, model and level): never a new Pi's.
  'AI_AGENT',
  'PI_CODING_AGENT',
  'PI_SESSION_ID',
  'PI_SESSION_FILE',
  'PI_PROVIDER',
  'PI_MODEL',
  'PI_REASONING_LEVEL',
  // What agy exports to the commands it runs (its outer session: conversation, language server, token) [P, P0]: never
  // a new agy's. The helper's environment builder removes the same names (remote-helper/agent_spec.go).
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_APP_DATA_DIR',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_TRAJECTORY_ID',
];

/** Remove them, Electron's Node mode and the terminal's identity, which the harness must not inherit. */
export function scrubHostEnv(env: NodeJS.ProcessEnv): void {
  delete env['ELECTRON_RUN_AS_NODE'];
  // A host is started detached from any terminal: the harness must not think it runs in one.
  delete env['TMUX'];
  delete env['TMUX_PANE'];
  delete env['TERM'];
  for (const name of OUTER_SESSION_ENV) delete env[name];
}
