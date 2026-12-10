/**
 * Microsoft Teams reads — Microsoft 365 (M365-MILESTONE-PREP §5.1 tools
 * 8–10). Read-only: listing the teams the connected user has joined,
 * listing a team's channels, and reading recent channel messages (HTML
 * stripped to text, newest first as Graph returns them).
 *
 * Scope reality (audit, M365 round 3): Graph offers no narrower delegated
 * permissions for these reads — Team.ReadBasic.All, Channel.ReadBasic.All
 * and ChannelMessage.Read.All are the minimum delegated scopes for their
 * endpoints, and they are work/school-account only. ChannelMessage.Read.All
 * is broader than ideal (every channel in every joined team); Graph forces
 * it — there is no per-channel delegated read scope. Flagged for paul's
 * D-M2-family decision in the round-3 audit, not silently accepted.
 */
import type { ConnectTool, ValidationOutcome } from './types.js';
import {
  graphClient,
  graphFailure,
  isRecord,
  rejectUnknownKeys,
  sized,
  str,
  stripHtml,
  validateLimit,
  validateOpaqueId,
  valueArray,
  type MicrosoftToolOptions,
} from './microsoft-tools-common.js';

export const MESSAGING_LIST_TEAMS = 'messaging.list_teams';
export const MESSAGING_LIST_CHANNELS = 'messaging.list_channels';
export const MESSAGING_READ_HISTORY = 'messaging.read_history';

const MAX_HISTORY_LIMIT = 50;

// ---------------------------------------------------------------- teams

export type NoArgs = Record<string, never>;

export function createMessagingListTeamsTool(opts: MicrosoftToolOptions = {}): ConnectTool<NoArgs> {
  return {
    capability: MESSAGING_LIST_TEAMS,
    modelName: 'messaging_list_teams',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: ['Team.ReadBasic.All'],
    description: 'List the Microsoft Teams teams the connected account has joined (names only). Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    validate: (raw) => {
      const bad = rejectUnknownKeys(raw, new Set());
      return bad ? { ok: false, detail: bad } : { ok: true, value: {} };
    },
    async execute(_args, deps) {
      const client = graphClient(deps, opts);
      try {
        // joinedTeams is defined on /me only; the token IS the connected
        // user, so /me is the connection's own account by construction.
        const json = await client.getJson('/me/joinedTeams?$select=id,displayName');
        const teams = valueArray(json)
          .map((t) => ({ id: str(t.id), displayName: str(t.displayName) }))
          .filter((t) => t.id !== null);
        return sized({ teams });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}

// ---------------------------------------------------------------- channels

export interface ListChannelsArgs {
  readonly teamId: string;
}

const CHANNELS_KEYS = new Set(['teamId']);

export function createMessagingListChannelsTool(
  opts: MicrosoftToolOptions = {},
): ConnectTool<ListChannelsArgs> {
  return {
    capability: MESSAGING_LIST_CHANNELS,
    modelName: 'messaging_list_channels',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: ['Channel.ReadBasic.All'],
    description: 'List the channels of one Microsoft Teams team, by the team id from messaging_list_teams. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Team id from messaging_list_teams' },
      },
      required: ['teamId'],
      additionalProperties: false,
    },
    validate: (raw) => {
      const bad = rejectUnknownKeys(raw, CHANNELS_KEYS);
      if (bad) return { ok: false, detail: bad };
      const id = validateOpaqueId(raw, 'teamId');
      return id.ok ? { ok: true, value: { teamId: id.value } } : id;
    },
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      try {
        const json = await client.getJson(
          `/teams/${encodeURIComponent(args.teamId)}/channels?$select=id,displayName,membershipType`,
        );
        const channels = valueArray(json)
          .map((c) => ({
            id: str(c.id),
            displayName: str(c.displayName),
            membershipType: str(c.membershipType),
          }))
          .filter((c) => c.id !== null);
        return sized({ channels });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}

// ---------------------------------------------------------------- history

export interface ReadHistoryArgs {
  readonly teamId: string;
  readonly channelId: string;
  readonly limit: number;
}

const HISTORY_KEYS = new Set(['teamId', 'channelId', 'limit']);

export function validateReadHistory(raw: Readonly<Record<string, unknown>>): ValidationOutcome<ReadHistoryArgs> {
  const bad = rejectUnknownKeys(raw, HISTORY_KEYS);
  if (bad) return { ok: false, detail: bad };
  const team = validateOpaqueId(raw, 'teamId');
  if (!team.ok) return team;
  const channel = validateOpaqueId(raw, 'channelId');
  if (!channel.ok) return channel;
  const limit = validateLimit(raw, 'limit', 20, MAX_HISTORY_LIMIT);
  if (!limit.ok) return limit;
  return { ok: true, value: { teamId: team.value, channelId: channel.value, limit: limit.value } };
}

function messageText(m: Record<string, unknown>): string {
  const body = isRecord(m.body) ? m.body : {};
  const content = str(body.content) ?? '';
  return body.contentType === 'html' ? stripHtml(content) : content.trim();
}

function messageAuthor(m: Record<string, unknown>): string | null {
  if (!isRecord(m.from)) return null;
  if (isRecord(m.from.user)) return str(m.from.user.displayName);
  if (isRecord(m.from.application)) return str(m.from.application.displayName);
  return null;
}

export function createMessagingReadHistoryTool(
  opts: MicrosoftToolOptions = {},
): ConnectTool<ReadHistoryArgs> {
  return {
    capability: MESSAGING_READ_HISTORY,
    modelName: 'messaging_read_history',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: ['ChannelMessage.Read.All'],
    description:
      'Read recent messages from one Microsoft Teams channel (plain text, newest first). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Team id from messaging_list_teams' },
        channelId: { type: 'string', description: 'Channel id from messaging_list_channels' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_HISTORY_LIMIT, description: 'How many messages (default 20)' },
      },
      required: ['teamId', 'channelId'],
      additionalProperties: false,
    },
    validate: (raw) => validateReadHistory(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const q = new URLSearchParams({ $top: String(args.limit) });
      try {
        const json = await client.getJson(
          `/teams/${encodeURIComponent(args.teamId)}/channels/${encodeURIComponent(args.channelId)}/messages?${q.toString()}`,
        );
        const messages = valueArray(json)
          .map((m) => ({
            id: str(m.id),
            createdDateTime: str(m.createdDateTime),
            author: messageAuthor(m),
            bodyText: messageText(m),
          }))
          .filter((m) => m.id !== null);
        return sized({ messages });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}
