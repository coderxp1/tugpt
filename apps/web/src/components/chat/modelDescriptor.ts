import { BUILT_IN_AGENT } from '@/lib/workspace/agents';
import type { PublicModel } from './types';

/**
 * How the composer names the selected MODEL, as opposed to the selected AGENT.
 *
 * The two selectors sit next to each other and answer different questions: the
 * agent menu says WHO answers (the TuGPT Assistant, or later a custom agent);
 * the model menu says WHICH assistant capability runs underneath. The raw
 * catalogue label cannot be shown as-is for that second job: for a route with
 * no customer tier yet, the presentation boundary (lib/workspace/
 * assistant-capabilities.ts) falls back to the agent's own name, so the model
 * button would repeat "TuGPT Assistant" verbatim — paul's 2026-12-09 review
 * flagged exactly that duplication.
 *
 * What this returns, from the data the chat really has:
 *  - a tier or route label that is already distinct from the agent's name
 *    ("Standard", "Advanced", a named route) is used unchanged;
 *  - a raw label of the form "<agent> (<qualifier>)" contributes only its
 *    qualifier ("Hosted option 1");
 *  - a label equal to the agent's name (or empty) carries no model identity
 *    of its own, so the caller-supplied slot name is used ("Capability" —
 *    the product's existing customer term for this slot, cf.
 *    workspace.model.choose / noneConfigured).
 *
 * CONF-1 still applies: provider names and upstream model names are
 * server-confidential (lib/chat/models.ts) and never reach this code, so
 * nothing here can — or should — invent them. Displaying the actual
 * authorized model and provider awaits the ROUTE-1 backend decision to emit
 * approved per-model customer metadata (the `experience` tier is the current
 * sanctioned vocabulary); until then this is the most specific honest name
 * the client can show.
 */
export function modelDisplayLabel(model: PublicModel, agentName: string, fallback: string): string {
  const label = model.label.trim();
  if (label === '' || label === agentName) return fallback;
  if (label.startsWith(`${agentName} (`) && label.endsWith(')')) {
    const qualifier = label.slice(agentName.length + 2, -1).trim();
    if (qualifier) return qualifier.charAt(0).toUpperCase() + qualifier.slice(1);
  }
  return label;
}

/** modelDisplayLabel bound to the built-in agent and a localized slot name. */
export function modelLabel(model: PublicModel, fallback: string): string {
  return modelDisplayLabel(model, BUILT_IN_AGENT.name, fallback);
}
