/**
 * Renderer state for harness sessions (experimental): one slice per
 * `(projectId, agentId)` (one Agents tab), fed by main's snapshot plus the
 * `evt:agent` stream, folded by the same function the host and main use. An event
 * is applied only to the slice its own project and agent id name, so tabs never
 * see each other's events.
 */
import { create } from 'zustand';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import type { AgentEventPush, AgentLink, AgentPushEvent, HarnessId } from '@shared/agent/types';
import { agentCockpit } from '../providerClient';
import { keysWithPrefix, withoutKey, withoutKeys } from '../lib/recordOps';

export interface AgentPaneSlice {
  agentId: string;
  /** False until main's snapshot has been applied. */
  loaded: boolean;
  /** True once main reported it holds nothing for this session. */
  absent: boolean;
  cwd: string | null;
  harness: HarnessId | null;
  link: AgentLink;
  linkDetail: string | null;
  /** Main is starting the session again on the project's connect (link `connecting` meanwhile): no Restart, no Close. */
  restoring: boolean;
  view: AgentView;
  /** Events that arrived while the snapshot was in flight. */
  early: AgentEventPush[];
}

interface AgentState {
  bySlot: Record<string, AgentPaneSlice>;
}

export const agentSlotKey = (projectId: string, agentId: string): string => `${projectId} ${agentId}`;

export const useAgentStore = create<AgentState>(() => ({ bySlot: {} }));

const emptySlice = (agentId: string): AgentPaneSlice => ({
  agentId,
  loaded: false,
  absent: false,
  cwd: null,
  harness: null,
  link: 'connecting',
  linkDetail: null,
  restoring: false,
  view: emptyAgentView(),
  early: [],
});

function patch(key: string, update: (slice: AgentPaneSlice) => AgentPaneSlice): void {
  useAgentStore.setState((s) => {
    const cur = s.bySlot[key];
    if (!cur) return s;
    const next = update(cur);
    return next === cur ? s : { bySlot: { ...s.bySlot, [key]: next } };
  });
}

/** Route one pushed event to its own session's slice; anything else is dropped. */
export function applyAgentPush(push: AgentPushEvent): void {
  const key = agentSlotKey(push.projectId, push.agentId);
  if ('reload' in push) {
    if (useAgentStore.getState().bySlot[key]?.agentId === push.agentId) load(push.projectId, push.agentId);
    return;
  }
  patch(key, (slice) => {
    if (slice.agentId !== push.agentId) return slice;
    if (!slice.loaded) return { ...slice, early: [...slice.early, push] };
    const view = foldAgentEvent(slice.view, push);
    return view === slice.view ? slice : { ...slice, view };
  });
}

function loadedSlice(snapshot: AgentSnapshot | null, live: AgentPaneSlice): AgentPaneSlice {
  // A host started by an older build sends a view without the newer fields.
  let view: AgentView = snapshot ? { ...emptyAgentView(), ...snapshot } : emptyAgentView();
  for (const push of live.early) view = foldAgentEvent(view, push);
  return {
    ...live,
    loaded: true,
    absent: !snapshot,
    cwd: snapshot?.cwd || null,
    harness: snapshot?.harness ?? null,
    link: snapshot?.link ?? 'connecting',
    linkDetail: snapshot?.linkDetail ?? null,
    restoring: snapshot?.restoring === true,
    view,
    early: [],
  };
}

/**
 * Read main's cache again. What is shown stays until the answer arrives (a card
 * must not disappear under the pointer); the answer already holds every event
 * main sent before it.
 */
function load(projectId: string, agentId: string): void {
  void agentCockpit.agent
    .snapshot({ projectId, agentId })
    .catch(() => null)
    .then((snapshot) =>
      patch(agentSlotKey(projectId, agentId), (live) =>
        live.agentId === agentId ? loadedSlice(snapshot, live) : live,
      ),
    );
}

let subscription: (() => void) | null = null;

/** How many mounted views hold each slot: more than one mounted view can show one session. */
const slotRefs = new Map<string, number>();

/** Mount a session's slice, attach to its host and load main's cache. Idempotent. */
export function openAgentSlot(projectId: string, agentId: string): void {
  subscription ??= agentCockpit.events.onAgent(applyAgentPush);
  const key = agentSlotKey(projectId, agentId);
  slotRefs.set(key, (slotRefs.get(key) ?? 0) + 1);
  if (useAgentStore.getState().bySlot[key]) return;
  useAgentStore.setState((s) => ({ bySlot: { ...s.bySlot, [key]: emptySlice(agentId) } }));
  void agentCockpit.agent
    .attach({ projectId, agentId })
    .catch(() => {})
    .then(() => load(projectId, agentId));
}

export function closeAgentSlot(projectId: string, agentId: string): void {
  const key = agentSlotKey(projectId, agentId);
  const left = (slotRefs.get(key) ?? 1) - 1;
  if (left > 0) {
    slotRefs.set(key, left);
    return;
  }
  slotRefs.delete(key);
  useAgentStore.setState((s) => {
    if (!(key in s.bySlot)) return s;
    const next = withoutKey(s.bySlot, key);
    return { bySlot: next };
  });
}

/** Drop every slice of a project (disconnect or eviction). */
export function clearAgentProject(projectId: string, only?: (agentId: string) => boolean): void {
  const prefix = `${projectId} `;
  useAgentStore.setState((s) => {
    // `only`: the sessions of one presence (a project's sessions on its other hosts are torn down on those hosts' own edges).
    const keys = keysWithPrefix(s.bySlot, prefix).filter((k) => !only || only(k.slice(prefix.length)));
    if (keys.length === 0) return s;
    for (const k of keys) slotRefs.delete(k);
    return { bySlot: withoutKeys(s.bySlot, keys) };
  });
}

/** Test-only: drop all slices and the shared subscription. */
export function resetAgentStoreForTest(): void {
  subscription?.();
  subscription = null;
  slotRefs.clear();
  useAgentStore.setState({ bySlot: {} });
}
