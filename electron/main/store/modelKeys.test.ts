/**
 * Golden strings for every key the host/project model persists or names on a host (step 4 of
 * docs/DESIGN.md "Projects and windows (persisted data)"). A refactor that changes any of these re-keys existing
 * data silently: a failing assertion here means a migration is needed, not a new golden value.
 */
import { describe, expect, it, vi } from 'vitest';

// hostLinkKey resolves an alias through ~/.ssh/config; pin the key FORM, never the machine's config.
vi.mock('../providers/remote/sshConfigResolve', () => ({
  resolveSshTarget: (spec: { host: string; port: number; user: string; identityPath?: string }) => ({
    host: spec.host,
    port: spec.port,
    user: spec.user,
    identityPath: spec.identityPath,
    resolvedHostName: false,
  }),
}));

import {
  LOCAL_HOST_ID,
  LOCATION_KEY_SEPARATOR,
  ModelKeyError,
  agentPaneKey,
  agentWindowId,
  canonicalRoot,
  locationKey,
  muxNamespaceKey,
  parseLocationKey,
} from '@shared/hostProject/keys';
import { hostLinkKey } from '../providers/remote/hostLink';
import { deriveSocketLocation, projectHash } from '../callback/socketPath';
import { MODEL_META_KEYS } from './modelMeta';
import { STEP4_FIRST_MIGRATION, STEP4_MIGRATIONS } from './migrations';
import { BACKUP_DIR_PREFIX, BACKUP_FILES, BACKUP_MANIFEST } from './backup';

describe('host id', () => {
  it('this computer is the constant "local"', () => {
    expect(LOCAL_HOST_ID).toBe('local');
  });

  it('a remote host id is stored per identity key, whose form is the SSH pool key', () => {
    expect(hostLinkKey({ kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv/a' })).toBe(
      '["u","box",22,null,null,true]',
    );
    expect(
      hostLinkKey(
        { kind: 'remote', host: 'build', user: 'dev', port: 2222, remotePath: '/x', identityPath: '/keys/id_b' },
        { hostKeyPolicy: { knownHostsPath: '/kh', tofu: false } },
      ),
    ).toBe('["dev","build",2222,"/keys/id_b","/kh",false]');
  });
});

describe('location key', () => {
  it('is hostId NUL canonical root', () => {
    expect(LOCATION_KEY_SEPARATOR).toBe('\u0000');
    expect(locationKey('local', '/Users/me/a b#c')).toBe('local\u0000/Users/me/a b#c');
    expect(locationKey('3f6c0c1e-0000-4000-8000-000000000001', '/srv/app/')).toBe(
      '3f6c0c1e-0000-4000-8000-000000000001\u0000/srv/app',
    );
    expect(locationKey('local', '/')).toBe('local\u0000/');
    expect(locationKey('local', '///')).toBe('local\u0000/');
    expect(locationKey('local', 'C:\\work\\repo\\')).toBe('local\u0000C:\\work\\repo');
    expect(locationKey('local', 'C:\\')).toBe('local\u0000C:\\');
  });

  it('round-trips through the parser and rejects anything not canonical', () => {
    const key = locationKey('h-1', '/srv/a b');
    expect(parseLocationKey(key)).toEqual({ hostId: 'h-1', root: '/srv/a b' });
    expect(parseLocationKey('h-1\u0000/srv/a/')).toBeNull();
    expect(parseLocationKey('h-1\u0000relative')).toBeNull();
    expect(parseLocationKey('\u0000/srv')).toBeNull();
    expect(parseLocationKey('no-separator')).toBeNull();
    expect(parseLocationKey('h\u0000/a\u0000b')).toBeNull();
  });

  it('refuses parts it cannot key', () => {
    expect(() => locationKey('', '/a')).toThrow(ModelKeyError);
    expect(() => locationKey('h\u0000x', '/a')).toThrow(ModelKeyError);
    expect(() => locationKey('h', 'relative/path')).toThrow(ModelKeyError);
    expect(() => canonicalRoot('')).toThrow(ModelKeyError);
  });
});

describe('window keys', () => {
  it('an agent window record is keyed by the agent id, and its pane/strip key is agent:<id>', () => {
    expect(agentWindowId('7d1e-agent')).toBe('7d1e-agent');
    expect(agentPaneKey('7d1e-agent')).toBe('agent:7d1e-agent');
    expect(() => agentWindowId('')).toThrow(ModelKeyError);
  });
});

describe('mux namespace key', () => {
  it('is the project id, unchanged', () => {
    expect(muxNamespaceKey('0b9e5c1a-proj')).toBe('0b9e5c1a-proj');
    expect(() => muxNamespaceKey('')).toThrow(ModelKeyError);
  });
});

describe('callback key', () => {
  it('is the first 12 hex of SHA-256(projectId); the socket name derives from it', () => {
    expect(projectHash('p-local-1')).toBe('2de65e7d6bbc');
    expect(projectHash('project-golden')).toBe('c1c9f24022b4');
    expect(deriveSocketLocation({ userDataDir: '/ud', projectId: 'project-golden', uid: 501 })).toEqual({
      socketPath: '/ud/callback/c1c9f24022b4.sock',
      dir: '/ud/callback',
      fallback: false,
    });
  });
});

describe('model bookkeeping names', () => {
  it('model_meta keys, step-4 migration versions and the backup layout are fixed', () => {
    expect(MODEL_META_KEYS).toEqual({
      backupDir: 'backup.pre-host-project-model',
      projectsShadow: 'compat.projects-shadow',
      agentResumeMirror: 'compat.agent-resume-mirror',
      orphansAcknowledged: 'windows.orphans-acknowledged',
      agentPermissionsAutoDefault: 'agent_permissions_auto_default_v1',
      agentPermissionsAutoDefaultNotice: 'agent_permissions_auto_default_notice_v1',
      rememberSentMessages: 'composer.remember-sent-messages',
      composerKeySet: 'composer.key-set',
      agentLaunchProfiles: 'agent.launch-profiles.v1',
    });
    expect(STEP4_FIRST_MIGRATION).toBe('0015_agent_cockpit_windows');
    expect([...STEP4_MIGRATIONS]).toEqual([
      '0015_agent_cockpit_windows',
      '0016_agent_cockpit_project_meta',
      '0017_agent_cockpit_note_locations',
      '0018_agent_cockpit_model_meta',
      '0019_agent_cockpit_host_addresses',
      '0020_agent_cockpit_recent_folders',
      '0021_agent_cockpit_terminal_folders',
      '0022_agent_cockpit_prompt_history',
      '0023_agent_cockpit_named_agent_windows',
    ]);
    expect(BACKUP_DIR_PREFIX).toBe('pre-host-project-model-');
    expect([...BACKUP_FILES]).toEqual(['config.json', 'agent-pane-resume.json', 'agent-permissions.json']);
    expect(BACKUP_MANIFEST).toBe('MANIFEST.json');
  });
});
