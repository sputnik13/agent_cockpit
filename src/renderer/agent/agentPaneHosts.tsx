/**
 * One mounted body per agent whose pane sits in a terminal window's split (cockpit mux), kept across every
 * restructure of that window's pane tree (zoom, unzoom, a split or a close next to it), the way a terminal keeps
 * its renderer in `terminalRegistry`.
 *
 * The body is mounted ONCE, by {@link InSplitAgentHost} in the workspace, into a host element that this registry
 * holds per (project, agent): a React portal, so its state (transcript scroll, setup panel, errors, the loaded
 * view) belongs to that one mount. The pane tree's leaf ({@link AgentPaneSlot}) only gives the host element a
 * place: it moves the element into its own box while it is mounted, and takes it out when it unmounts. A leaf that
 * remounts at a new position therefore moves the same element; it never mounts a second body. Without a registered
 * host (the agent is not reported as placed), the leaf stays empty and the agent keeps its own tab body, so an
 * agent is never mounted twice.
 *
 * Nothing here reads or sends a size: an agent body fills the pane's pixels and has no cell geometry.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { AgentPaneLeaf } from './AgentPaneLeaf';

interface AgentPaneHostsState {
  /** The host element of each in-split agent body, by {@link agentHostKey}. */
  hosts: Record<string, HTMLDivElement>;
  /** Whether the pane tree shows the agent's pane as the active pane of the visible window. */
  active: Record<string, boolean>;
  register: (key: string, el: HTMLDivElement) => void;
  unregister: (key: string, el: HTMLDivElement) => void;
  setActive: (key: string, active: boolean) => void;
}

export const agentHostKey = (projectId: string, agentId: string): string => `${projectId}\u0000${agentId}`;

const omit = <T,>(m: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in m)) return m;
  const next = { ...m };
  delete next[key];
  return next;
};

export const useAgentPaneHosts = create<AgentPaneHostsState>((set) => ({
  hosts: {},
  active: {},
  register: (key, el) => set((s) => (s.hosts[key] === el ? s : { hosts: { ...s.hosts, [key]: el } })),
  unregister: (key, el) =>
    set((s) => (s.hosts[key] === el ? { hosts: omit(s.hosts, key), active: omit(s.active, key) } : s)),
  setActive: (key, active) =>
    set((s) => (!!s.active[key] === active ? s : { active: active ? { ...s.active, [key]: true } : omit(s.active, key) })),
}));

/**
 * The one body of an in-split agent. Rendered by the workspace for each agent the report places in a split; its
 * element is attached wherever the pane tree's leaf currently is (or nowhere while no leaf shows it).
 */
export function InSplitAgentHost({ projectId, agentId }: { projectId: string; agentId: string }): JSX.Element {
  const key = agentHostKey(projectId, agentId);
  const [el] = useState(() => {
    const div = document.createElement('div');
    div.className = 'h-full min-h-0 min-w-0';
    div.dataset.agentBody = agentId;
    return div;
  });
  useLayoutEffect(() => {
    useAgentPaneHosts.getState().register(key, el);
    return () => {
      useAgentPaneHosts.getState().unregister(key, el);
      el.remove();
    };
  }, [key, el]);
  const active = useAgentPaneHosts((s) => !!s.active[key]);
  return createPortal(<AgentPaneLeaf projectId={projectId} agentId={agentId} active={active} />, el);
}

/**
 * The pane tree's leaf for an agent pane: a box the agent's host element is moved into. A mouse-down inside it
 * selects the pane (the body is a portal, so React's own events do not reach the leaf; the native one does).
 */
export function AgentPaneSlot({
  projectId,
  agentId,
  active,
  onSelect,
}: {
  projectId: string;
  agentId: string;
  active: boolean;
  onSelect: () => void;
}): JSX.Element {
  const key = agentHostKey(projectId, agentId);
  const el = useAgentPaneHosts((s) => s.hosts[key]);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot || !el) return;
    slot.appendChild(el);
    return () => {
      if (el.parentNode === slot) el.remove();
    };
  }, [el]);
  useLayoutEffect(() => {
    if (!el) return;
    useAgentPaneHosts.getState().setActive(key, active);
    return () => useAgentPaneHosts.getState().setActive(key, false);
  }, [el, key, active]);
  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;
    const down = (): void => onSelectRef.current();
    slot.addEventListener('mousedown', down);
    return () => slot.removeEventListener('mousedown', down);
  }, []);
  return <div ref={slotRef} className="h-full min-h-0 min-w-0" data-agent-slot={agentId} />;
}
