// @vitest-environment node
/**
 * `BrokerAgentManager.moveView` (step 4, P4.6): a moved agent window's view under its old project ends there (its
 * status entry is told gone) and this run's own sessions name the new project, so an isolated run's quit still stops
 * it; nothing is sent to the helper.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import type { AgentStatusPush } from '@shared/agent/attention';
import { BrokerAgentManager } from './brokerManager';
import type { BrokerClient } from './host/broker/client';

describe('BrokerAgentManager.moveView', () => {
  it('ends the old project status entry, renames its own-session entry, and sends nothing to a helper', () => {
    const client = vi.fn(() => {
      throw new Error('no helper call expected');
    });
    const m = new BrokerAgentManager({
      profileHash: () => 'prof',
      client: client as unknown as (p: string) => BrokerClient,
      startClient: async () => {
        throw new Error('no helper start expected');
      },
      adapter: () => {
        throw new Error('no adapter expected');
      },
      hostOf: () => 'local',
    });
    const statuses: AgentStatusPush[] = [];
    m.setStatusListener((p) => statuses.push(p));
    const own = (m as unknown as { own: Map<string, { projectId: string; agentId: string }> }).own;
    // The key is (host, agent id): the same for both projects of one host.
    own.set('local agent-1', { projectId: 'p-a', agentId: 'agent-1' });
    m.moveView({ projectId: 'p-a', agentId: 'agent-1' }, 'p-b');
    expect(statuses).toEqual([{ projectId: 'p-a', agentId: 'agent-1', attention: null }]);
    expect([...own]).toEqual([['local agent-1', { projectId: 'p-b', agentId: 'agent-1' }]]);
    // An agent this run did not start is not added.
    m.moveView({ projectId: 'p-a', agentId: 'agent-2' }, 'p-b');
    expect(own.size).toBe(1);
    expect(client).not.toHaveBeenCalled();
  });
});
