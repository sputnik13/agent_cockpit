import { describe, it, expect } from 'vitest';
import {
  backendForSetting,
  backendProbeCommand,
  backendSwitchPrompt,
  killBackendCommand,
  parseBackendProbe,
  planBackendSwitch,
} from './hostBackend';

describe('hostBackend', () => {
  it('maps terminalBackend to the host payload', () => {
    expect(backendForSetting('cockpit-mux')).toBe('mux');
    expect(backendForSetting('control-mode')).toBe('tmux');
    expect(backendForSetting('session-per-tab')).toBe('tmux');
  });

  it('probe command checks the cockpit tmux socket, the mux daemon (not bridges) and the scope', () => {
    const c = backendProbeCommand({ tmuxSocket: 'agent-cockpit', scopeUnit: 'cockpit-devenv' });
    expect(c).toContain('tmux -L agent-cockpit show-options -g');
    expect(c).toContain('[c]ockpit-mux'); // self-match guard
    expect(c).toContain('--home $HOME/.agent-cockpit/mux');
    expect(c).toContain('systemctl --user is-active cockpit-devenv.scope');
    // anchored: the daemon regex ends at end-of-line so `… bridge` clients never match
    expect(c).toMatch(/--persist-scrollback\.\*\)\?\\\$"/);
  });

  it('daemon regex matches the daemon and handoff child, not bridge clients', () => {
    const c = backendProbeCommand({ tmuxSocket: 's', scopeUnit: 'u' });
    const m = /-f "([^"]+)"/.exec(c)![1]!.replace('$HOME', '/home/u').replace('\\$', '$');
    const re = new RegExp(m);
    expect(re.test('/home/u/.agent-cockpit/cockpit-mux-0.1-linux-amd64 --home /home/u/.agent-cockpit/mux')).toBe(true);
    expect(
      re.test('/x/cockpit-mux-1 --home /home/u/.agent-cockpit/mux --persist-scrollback=true --socket=3'),
    ).toBe(true);
    expect(re.test('/x/cockpit-mux-1 --home /home/u/.agent-cockpit/mux bridge')).toBe(false);
    expect(re.test("sh -c pgrep -f [c]ockpit-mux[^ ]* --home /home/u/.agent-cockpit/mux")).toBe(false);
  });

  it('parses probe output; null when incomplete', () => {
    expect(parseBackendProbe('tmux=1\nmux=0\nscope=1\n')).toEqual({ tmux: true, mux: false, scope: true });
    expect(parseBackendProbe('tmux=1\nmux=0\n')).toBeNull();
    expect(parseBackendProbe('')).toBeNull();
  });

  it('plans: kills only the OTHER backend; flags same-backend uncapped', () => {
    expect(planBackendSwitch({ tmux: true, mux: false, scope: true }, 'mux')).toEqual({
      kill: 'tmux',
      sameBackendUncapped: false,
    });
    expect(planBackendSwitch({ tmux: false, mux: true, scope: false }, 'tmux').kill).toBe('mux');
    expect(planBackendSwitch({ tmux: true, mux: true, scope: false }, 'tmux')).toEqual({
      kill: 'mux',
      sameBackendUncapped: true,
    });
    expect(planBackendSwitch({ tmux: false, mux: false, scope: false }, 'mux')).toEqual({
      kill: null,
      sameBackendUncapped: false,
    });
  });

  it('kill commands: tmux kill-server; mux TERM→KILL then removes the stale socket', () => {
    expect(killBackendCommand('tmux', 'agent-cockpit')).toContain('tmux -L agent-cockpit kill-server');
    const k = killBackendCommand('mux', 'x');
    expect(k).toContain('pkill -TERM');
    expect(k).toContain('pkill -KILL');
    expect(k).toContain('rm -f "$HOME/.agent-cockpit/mux/mux.sock"');
  });

  it('prompt names the host and says panes end', () => {
    const p = backendSwitchPrompt({ host: 'me@box', from: 'tmux', to: 'mux' });
    expect(p.message).toContain('me@box');
    expect(p.detail).toMatch(/ENDS ALL OPEN TERMINAL PANES/);
  });
});
