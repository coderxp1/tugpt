/**
 * calendar.list_events — Microsoft 365 (Outlook), read-only
 * (M365-MILESTONE-PREP §5.1 tool 1). Lists event subjects and times in a
 * window via Graph calendarView — unlike find_availability (which returns
 * computed free slots only), this returns the events themselves, so it
 * requires Calendars.Read, not the narrower Calendars.ReadBasic.
 * Attendee lists are not returned (organizer only); bodies never.
 */
import type { ConnectTool, ValidationOutcome } from './types.js';
import {
  graphClient,
  graphFailure,
  isRecord,
  rejectUnknownKeys,
  sized,
  str,
  userBase,
  validateLimit,
  valueArray,
  type MicrosoftToolOptions,
} from './microsoft-tools-common.js';

export const CALENDAR_LIST_EVENTS = 'calendar.list_events';
export const CALENDAR_LIST_ACCEPTED_SCOPES = ['Calendars.Read'] as const;

const MAX_WINDOW_DAYS = 62;
const MAX_LIMIT = 50;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const KEYS = new Set(['start', 'end', 'limit']);
const SELECT = 'id,subject,start,end,isAllDay,organizer,location';

export interface CalendarListEventsArgs {
  readonly start: string;
  readonly end: string;
  readonly limit: number;
}

export function validateCalendarListEvents(
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<CalendarListEventsArgs> {
  const bad = rejectUnknownKeys(raw, KEYS);
  if (bad) return { ok: false, detail: bad };
  const { start, end } = raw;
  if (typeof start !== 'string' || !ISO_INSTANT.test(start)) {
    return { ok: false, detail: 'start must be ISO-8601 with offset' };
  }
  if (typeof end !== 'string' || !ISO_INSTANT.test(end)) {
    return { ok: false, detail: 'end must be ISO-8601 with offset' };
  }
  const s = Date.parse(start);
  const e = Date.parse(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) {
    return { ok: false, detail: 'end must be after start' };
  }
  if (e - s > MAX_WINDOW_DAYS * 86_400_000) {
    return { ok: false, detail: `window exceeds ${MAX_WINDOW_DAYS} days` };
  }
  const limit = validateLimit(raw, 'limit', 25, MAX_LIMIT);
  if (!limit.ok) return limit;
  return {
    ok: true,
    value: { start: new Date(s).toISOString(), end: new Date(e).toISOString(), limit: limit.value },
  };
}

function zoned(v: unknown): { dateTime: string | null; timeZone: string | null } {
  if (!isRecord(v)) return { dateTime: null, timeZone: null };
  return { dateTime: str(v.dateTime), timeZone: str(v.timeZone) };
}

export function createCalendarListEventsTool(
  opts: MicrosoftToolOptions = {},
): ConnectTool<CalendarListEventsArgs> {
  return {
    capability: CALENDAR_LIST_EVENTS,
    modelName: 'calendar_list_events',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: CALENDAR_LIST_ACCEPTED_SCOPES,
    description:
      "List events (subject, start, end, organizer, location — no bodies, no attendee lists) from the connected Microsoft 365 calendar in a time window. Read-only.",
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'Window start, ISO-8601 with offset' },
        end: { type: 'string', description: `Window end, ISO-8601 with offset; at most ${MAX_WINDOW_DAYS} days after start` },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
      },
      required: ['start', 'end'],
      additionalProperties: false,
    },
    validate: (raw) => validateCalendarListEvents(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const q = new URLSearchParams({
        startDateTime: args.start,
        endDateTime: args.end,
        $select: SELECT,
        $top: String(args.limit),
        $orderby: 'start/dateTime',
      });
      try {
        const json = await client.getJson(`${userBase(deps)}/calendarView?${q.toString()}`);
        const events = valueArray(json)
          .map((ev) => {
            const organizer =
              isRecord(ev.organizer) && isRecord(ev.organizer.emailAddress)
                ? str(ev.organizer.emailAddress.address)
                : null;
            const location = isRecord(ev.location) ? str(ev.location.displayName) : null;
            return {
              id: str(ev.id),
              subject: str(ev.subject),
              start: zoned(ev.start),
              end: zoned(ev.end),
              isAllDay: typeof ev.isAllDay === 'boolean' ? ev.isAllDay : null,
              organizer,
              location,
            };
          })
          .filter((ev) => ev.id !== null);
        return sized({ events, fetchedAt: new Date(deps.now()).toISOString() });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}
