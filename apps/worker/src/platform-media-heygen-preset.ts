/**
 * @file platform-media-heygen-preset.ts
 * @description The HeyGen platform registration preset (ADR-022 D5) — the
 * version-controlled design an operator applies through the existing
 * platform control-center routes when registering the FIRST platform
 * endpoint and binding the video.generate capability to it. Before this
 * module, the binding config existed only as operator folklore ("set
 * after discovery"); the preset pins the values that are already proven
 * by the recorded HeyGen MCP surface so registration is a reviewable
 * act, not an improvisation.
 *
 * Sources for every value below (no live calls were made to produce
 * this file):
 *   - ADR-022 D5: endpoint https://mcp.heygen.com/mcp/v1/ (resource URI
 *     exactly /mcp/v1), OAuth 2.0 authorization-code + PKCE, operator
 *     performs the authorization once on the designated TuGPT HeyGen
 *     account; tokens live only in the broker's platform scope.
 *   - The recorded HeyGen MCP surface (list-tools, 2026-11-23, 130
 *     tools): generation via create_video_agent; reads via
 *     get_video_agent_session and get_video; account reads
 *     get_current_user / show_my_plan; catalogues list_voices /
 *     list_avatar_groups / list_videos.
 *   - The verified create_video_agent flow (2026-11-23): arguments
 *     include mode='generate' and orientation='portrait'|'landscape';
 *     the call returns a session id AND a video id at once; poll
 *     get_video_agent_session until its status reads 'completed', then
 *     call get_video with the video id for the playback/download URLs.
 *     First recorded render took ~15 minutes end to end — hence the
 *     polling budget below (80 polls × 30 s ≈ 40 min ceiling).
 *
 * Registration procedure (operator, control-center platform routes):
 *   1. Create the platform endpoint with HEYGEN_MCP_URL.
 *   2. Run the platform OAuth start for the endpoint; authorize on the
 *      designated TuGPT HeyGen account. The broker takes custody of the
 *      tokens under its platform namespace (ADR-022 D2).
 *   3. Snapshot/discovery: refresh the endpoint snapshot and CONFIRM the
 *      approved snapshot contains create_video_agent,
 *      get_video_agent_session and get_video, and confirm each tool's
 *      input-schema argument names against the preset's templates
 *      (the platform resolver validates arguments against the approved
 *      snapshot schema on every call and fails closed on mismatch).
 *      Also confirm list_videos and the reconcile payload paths in
 *      HEYGEN_VIDEO_BINDING: without them an uncertain submission
 *      cannot be reconciled automatically and waits for a human
 *      resolution (it still never resubmits).
 *      CONFIRM, specifically, that create_video_agent's input schema
 *      carries a `title` argument: the binding embeds the submission's
 *      correlation identifier in it (HEYGEN_VIDEO_BINDING's
 *      correlationArg), and list_videos items must echo that title
 *      back for reconciliation to adopt anything. If the snapshot has
 *      no title argument, do NOT enable the binding — the resolver
 *      would fail every submit closed (before billing, so safely, but
 *      the capability would be dead) and, worse, a submission made
 *      without the token could never be adopted automatically. The
 *      recorded surface documents no pagination for list_videos; if
 *      the snapshot shows one (a next-page token in the payload),
 *      set reconcileNextPagePath/reconcilePageArgs accordingly —
 *      until then a catalogue longer than one page can hide a match,
 *      which degrades reconciliation to 'not_found' (the job stays
 *      uncertain), never to a wrong adoption.
 *   4. Classify the three tools financial-class in effect (they consume
 *      platform credits / read billable state) per ADR-022 D5.
 *   5. Create the video.generate binding with HEYGEN_VIDEO_BINDING
 *      (toolName + config below) and enable it.
 *   6. Keep the capability's entitlement flag (media_generation) OFF for
 *      every org until paul approves the first live test — registration
 *      alone must not make the capability reachable.
 *
 * The preset deliberately records the SESSION id as the job's external
 * id (idPath 'session_id'): the session read is the recorded polling
 * surface, and its terminal payload carries the video id (the same
 * shape Orba's status reconciliation relies on), which the executor's
 * result phase passes to get_video as {{statusVideoId}}. A resumed job
 * therefore needs nothing beyond the recorded session id.
 */

export const HEYGEN_MCP_URL = 'https://mcp.heygen.com/mcp/v1';
/** OAuth resource indicator — the path-specific value; the root resource is rejected by the server (recorded 2026-11-23). */
export const HEYGEN_MCP_RESOURCE = 'https://mcp.heygen.com/mcp/v1';
export const HEYGEN_AUTHORIZATION_URL = 'https://api2.heygen.com/v1/oauth/authorize';
export const HEYGEN_TOKEN_URL = 'https://api2.heygen.com/v1/oauth/token';

/** Tools the video.generate binding depends on; all must be in the approved snapshot. */
export const HEYGEN_VIDEO_TOOLS = ['create_video_agent', 'get_video_agent_session', 'get_video'] as const;

/**
 * Provider-history discovery for uncertain submissions (migration
 * 20261129000017): list_videos is the recorded surface's catalogue of
 * the account's videos — the only history a lost session id can be
 * reconciled against. If the approved snapshot lacks it (or the
 * binding omits the reconcile config), reconciliation records
 * 'not_found' and the job waits for a human; it never resubmits.
 */
export const HEYGEN_RECONCILE_TOOLS = ['list_videos'] as const;

/** Read-only tools used by operators for balance/plan checks — never bound to a capability. */
export const HEYGEN_OPERATOR_READ_TOOLS = ['get_current_user', 'show_my_plan', 'list_videos'] as const;

export const HEYGEN_VIDEO_BINDING = {
  toolName: 'create_video_agent',
  config: {
    submitArgs: {
      prompt: '{{brief}}',
      mode: 'generate',
      orientation: '{{orientation}}',
    },
    // Correlation identifier (paul 2026-12-10 §2 hardening): the
    // recorded surface offers no metadata/tags field on
    // create_video_agent, so the token rides in the title argument
    // as a bracketed suffix — 'a bakery at dawn
    // [tugpt:<jobId>:1:<nonce>]' — and list_videos echoes the title
    // back, which is where reconciliation reads it
    // (reconcileCorrelationPath). The token is unique per job AND
    // per attempt, and its nonce component is a per-attempt CSPRNG
    // suffix, so the token is unguessable from the job's public
    // identifiers; extraction is anchored to the bracketed suffix,
    // so a token quoted inside another job's prompt text never
    // extracts as a match. A resubmitted job's new video can never
    // be confused with the lost one.
    correlationArg: 'title',
    correlationTemplate: '{{prompt}} [{{correlationId}}]',
    idPath: 'session_id',
    statusTool: 'get_video_agent_session',
    statusArgs: { session_id: '{{externalId}}' },
    statusPath: 'status',
    doneValues: ['completed'],
    failedValues: ['failed', 'error', 'cancelled'],
    resultTool: 'get_video',
    resultArgs: { video_id: '{{statusVideoId}}' },
    resultIdPath: 'video_id',
    resultUrlPath: 'video_url',
    // Uncertain-submission reconciliation against the recorded
    // catalogue. Adoption requires the correlation token embedded in
    // the item's title (reconcileCorrelationPath) inside the
    // created-at window; the title TEXT is only a secondary signal —
    // it is counted in the record but never adopts, because another
    // customer's video can share a title and cannot carry this job's
    // token. The payload paths follow the recorded list_videos
    // naming and MUST be confirmed against the approved snapshot at
    // registration, exactly like the avatar binding's argument names:
    // a wrong path degrades reconciliation to 'not_found' (the job
    // waits for a human), never to a resubmission.
    reconcileTool: 'list_videos',
    reconcileArgs: {},
    reconcileListPath: 'videos',
    reconcileIdPath: 'video_id',
    reconcileCreatedPath: 'created_at',
    reconcileCorrelationPath: 'title',
    reconcileTitlePath: 'title',
    maxPolls: 80,
    pollIntervalMs: 30_000,
  },
} as const;

/**
 * Avatar capability preset (capability key video.generate_from_avatar):
 * the recorded surface's direct avatar creation tool, bound as its OWN
 * capability under the same preset/broker/entitlement pattern — never
 * folded into video.generate, so it can be entitled, priced and
 * disabled independently. It ships NOT-AVAILABLE: the capability only
 * becomes entitled when an operator registers this binding enabled AND
 * the org holds the media_generation flag (the same double gate as the
 * video capability); nothing here makes a live call.
 *
 * Shape notes, honestly bounded by the recorded surface (2026-11-23
 * list-tools): create_video_from_avatar creates a video directly (no
 * agent session), so the external id is the video id and the status
 * read is get_video itself — the same tool the video binding uses as
 * its result phase. The argument names in submitArgs (avatar_id,
 * prompt) follow the recorded tool naming convention and MUST be
 * confirmed against the approved snapshot's input schema at
 * registration; the resolver validates arguments against that schema
 * on every call and fails closed on mismatch, so a wrong name can
 * never reach the provider. The recorded surface documents NO progress
 * field (stage-level progress only) and NO cancel/delete tool, so the
 * binding sets neither progressPath nor cancelTool — cancellation is
 * local, exactly as for the video capability.
 */
export const HEYGEN_AVATAR_TOOLS = ['create_video_from_avatar', 'get_video'] as const;

export const HEYGEN_AVATAR_BINDING = {
  toolName: 'create_video_from_avatar',
  config: {
    submitArgs: {
      avatar_id: '{{avatarId}}',
      prompt: '{{prompt}}',
    },
    idPath: 'video_id',
    statusTool: 'get_video',
    statusArgs: { video_id: '{{externalId}}' },
    statusPath: 'status',
    doneValues: ['completed'],
    failedValues: ['failed', 'error', 'cancelled'],
    resultUrlPath: 'video_url',
    maxPolls: 80,
    pollIntervalMs: 30_000,
  },
} as const;
