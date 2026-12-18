/**
 * UI kill switch only; authenticated API/RLS authorization is always required.
 *
 * Custom agents are a shipped feature: the Agents API, its RLS policies and
 * the agent turn runtime are the authorization boundary, and they exist in
 * every deployment. The UI is therefore enabled by default in every tier.
 * Setting NEXT_PUBLIC_TUGPT_WORKSPACE_AGENTS to exactly 'false' closes the
 * UI as an operator kill switch (for example while an incident is handled);
 * it never widens or narrows what the API itself allows.
 */
export function workspaceAgentsEnabled(optOut: string | undefined): boolean {
  return optOut !== 'false';
}
