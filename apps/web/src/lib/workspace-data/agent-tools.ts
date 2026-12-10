/**
 * The caller-intersection for custom-agent tools, as pure functions.
 *
 * An agent's configured tools are an upper bound, never a grant: at run
 * time they are intersected with what THIS caller has connected, in
 * THIS organization — the capability rows of list_chat_capabilities,
 * which are already scoped to the caller's org, the caller's own
 * connections and the org's policy. A tool the caller cannot use is
 * reported as unavailable with a reason; it is never attached silently
 * and never fatal to the turn.
 *
 * Extracted from agent-turn.ts (where the composition still lives) so
 * the property is directly testable: partition first (no registry
 * needed — its result decides whether loading the registry is worth
 * it), then attach (registry + model checks), preserving the exact
 * ordering of both lists.
 */
import { toolAvailable } from '@/lib/chat/connect';
import type { ChatToolRegistry } from '@/lib/chat/mcp';
import type { CapabilityRow } from '@/lib/chat/store';
import type { AgentTool } from './agents';

export type UnavailableAgentTool = AgentTool & { readonly reason: string };

/**
 * Split the agent's tools into candidates for attachment (the caller
 * has the capability connected and did not already @-mention it) and
 * the unavailable rest, each with its reason: 'not_available' when the
 * caller's capability list has no such row at all, or the row's state
 * ('requires_connection', 'disabled_by_policy', 'not_available').
 */
export function partitionAgentTools(
  agentTools: readonly AgentTool[],
  caps: readonly CapabilityRow[],
  mentioned: readonly CapabilityRow[],
): { candidates: CapabilityRow[]; unavailable: UnavailableAgentTool[] } {
  const candidates: CapabilityRow[] = [];
  const unavailable: UnavailableAgentTool[] = [];
  for (const t of agentTools) {
    const row = caps.find((c) => c.capabilityKey === t.capability && c.providerKey === t.provider);
    if (!row) unavailable.push({ ...t, reason: 'not_available' });
    else if (row.state !== 'connected') unavailable.push({ ...t, reason: row.state });
    else if (!mentioned.includes(row)) candidates.push(row);
  }
  return { candidates, unavailable };
}

/**
 * Attach the candidates the registry can actually run for a
 * tool-capable model. The rest degrade to unavailable:
 * 'not_available_in_chat' when no runnable tool backs the row,
 * 'model_without_tools' when the model cannot call tools at all.
 */
export function attachAgentTools(
  candidates: readonly CapabilityRow[],
  registry: ChatToolRegistry,
  modelToolCalling: boolean,
): { attached: CapabilityRow[]; unavailable: UnavailableAgentTool[] } {
  const attached: CapabilityRow[] = [];
  const unavailable: UnavailableAgentTool[] = [];
  for (const row of candidates) {
    const t = { capability: row.capabilityKey, provider: row.providerKey };
    if (!toolAvailable(row, registry)) unavailable.push({ ...t, reason: 'not_available_in_chat' });
    else if (!modelToolCalling) unavailable.push({ ...t, reason: 'model_without_tools' });
    else attached.push(row);
  }
  return { attached, unavailable };
}
