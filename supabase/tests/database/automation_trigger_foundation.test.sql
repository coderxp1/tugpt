-- automation_trigger_foundation.test.sql
-- Migration 20261129000014: the workflow-automation trigger's data
-- model — rules, runs ledger, queue, enqueue trigger.
--
-- The claims that carry this file:
--
--   FIXED SHAPE, SHIPPED OFF. A rule names the one trigger kind and
--   an agent of its OWN organization (a cross-org agent is refused
--   structurally); one rule per (org, kind); rules are created
--   disabled and only owner/admins can create or change them.
--
--   THE TRIGGER FIRES ONLY FOR ENABLED RULES. A conversation in an
--   org whose rule is disabled produces no run and no queue message;
--   enabling the rule makes the next conversation produce exactly
--   one queued run and one metadata-only queue message.
--
--   RUNS ARE SYSTEM-WRITTEN. Members can read their org's runs; no
--   authenticated role can insert or update them, and another org's
--   runs are invisible.
BEGIN;
SELECT plan(18);

INSERT INTO auth.users (id, email) VALUES
  ('c5000000-0000-4000-8000-0000000000a1', 'c5-owner@example.test'),
  ('c5000000-0000-4000-8000-0000000000a2', 'c5-member@example.test'),
  ('c5000000-0000-4000-8000-0000000000b1', 'c5-other@example.test');
INSERT INTO public.profiles (id, email) VALUES
  ('c5000000-0000-4000-8000-0000000000a1', 'c5-owner@example.test'),
  ('c5000000-0000-4000-8000-0000000000a2', 'c5-member@example.test'),
  ('c5000000-0000-4000-8000-0000000000b1', 'c5-other@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.organizations (id, name, slug) VALUES
  ('c5000000-0000-4000-8000-00000000000a', 'C5 Org', 'c5-org'),
  ('c5000000-0000-4000-8000-00000000000b', 'C5 Other', 'c5-other');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-0000000000a1', 'owner'),
  ('c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-0000000000a2', 'viewer'),
  ('c5000000-0000-4000-8000-00000000000b', 'c5000000-0000-4000-8000-0000000000b1', 'owner')
ON CONFLICT DO NOTHING;
INSERT INTO public.custom_agents (id, organization_id, owner_user_id, name, instructions, visibility) VALUES
  ('c5000000-0000-4000-8000-00000000aa01', 'c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-0000000000a1', 'C5 agent A', 'Rules.', 'organization'),
  ('c5000000-0000-4000-8000-00000000bb01', 'c5000000-0000-4000-8000-00000000000b', 'c5000000-0000-4000-8000-0000000000b1', 'C5 agent B', 'Rules.', 'organization');
INSERT INTO public.business_profiles (id, organization_id, display_name) VALUES
  ('c5000000-0000-4000-8000-000000000101', 'c5000000-0000-4000-8000-00000000000a', 'Recepción'),
  ('c5000000-0000-4000-8000-000000000102', 'c5000000-0000-4000-8000-00000000000b', 'Recepción');
INSERT INTO public.whatsapp_connections (id, organization_id, business_profile_id, phone_number, provider_phone_number_id, status) VALUES
  ('c5000000-0000-4000-8000-000000000201', 'c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-000000000101', '+34600000051', 'c5-conn-a', 'active'),
  ('c5000000-0000-4000-8000-000000000202', 'c5000000-0000-4000-8000-00000000000b', 'c5000000-0000-4000-8000-000000000102', '+34600000052', 'c5-conn-b', 'active');

-- --- Rule creation: role gate, defaults, structural tenancy ---------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c5000000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
SELECT throws_ok(
  $$INSERT INTO public.automation_rules (organization_id, trigger_kind, agent_id, created_by)
    VALUES ('c5000000-0000-4000-8000-00000000000a', 'whatsapp_conversation_created',
            'c5000000-0000-4000-8000-00000000aa01', 'c5000000-0000-4000-8000-0000000000a2')$$,
  '42501',
  'new row violates row-level security policy for table "automation_rules"',
  'T1: a plain member cannot create an automation rule');

SELECT set_config('request.jwt.claims', '{"sub":"c5000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
SELECT lives_ok(
  $$INSERT INTO public.automation_rules (id, organization_id, trigger_kind, agent_id, created_by)
    VALUES ('c5000000-0000-4000-8000-000000000301', 'c5000000-0000-4000-8000-00000000000a',
            'whatsapp_conversation_created', 'c5000000-0000-4000-8000-00000000aa01',
            'c5000000-0000-4000-8000-0000000000a1')$$,
  'T2: the owner creates the org''s rule');
RESET ROLE;

SELECT ok(
  NOT (SELECT enabled FROM public.automation_rules WHERE id = 'c5000000-0000-4000-8000-000000000301'),
  'T3: a rule ships disabled — creating one changes nothing');

-- Retargeted (Batch 09): as originally sequenced this insert named org A,
-- which already holds a rule for the kind after T2, so the (org, kind)
-- unique index fired first and the composite FK was unreachable. Naming
-- org B (no rule yet) with org A's agent exercises exactly the FK.
SELECT throws_ok(
  $$INSERT INTO public.automation_rules (organization_id, trigger_kind, agent_id)
    VALUES ('c5000000-0000-4000-8000-00000000000b', 'whatsapp_conversation_created',
            'c5000000-0000-4000-8000-00000000aa01')$$,
  '23503',
  'insert or update on table "automation_rules" violates foreign key constraint "automation_rules_agent_same_org_fk"',
  'T4: a rule cannot name another organization''s agent (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.automation_rules (organization_id, trigger_kind, agent_id)
    VALUES ('c5000000-0000-4000-8000-00000000000a', 'whatsapp_conversation_created',
            'c5000000-0000-4000-8000-00000000aa01')$$,
  '23505',
  'duplicate key value violates unique constraint "automation_rules_org_kind_unique"',
  'T5: one rule per (organization, trigger kind)');

SELECT throws_ok(
  $$INSERT INTO public.automation_rules (organization_id, trigger_kind, agent_id)
    VALUES ('c5000000-0000-4000-8000-00000000000b', 'email_received',
            'c5000000-0000-4000-8000-00000000bb01')$$,
  '23514',
  'new row for relation "automation_rules" violates check constraint "automation_rules_trigger_kind_check"',
  'T6: the trigger shape is fixed — no second kind can be written');

-- A member's attempt to enable the rule silently changes nothing (RLS).
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c5000000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
UPDATE public.automation_rules SET enabled = true WHERE id = 'c5000000-0000-4000-8000-000000000301';
RESET ROLE;
SELECT ok(
  NOT (SELECT enabled FROM public.automation_rules WHERE id = 'c5000000-0000-4000-8000-000000000301'),
  'T7: a plain member cannot enable the rule');

-- --- Disabled: a new conversation fires nothing ---------------------------------

INSERT INTO public.conversations (id, organization_id, whatsapp_connection_id, contact_phone, status) VALUES
  ('c5000000-0000-4000-8000-000000000401', 'c5000000-0000-4000-8000-00000000000a',
   'c5000000-0000-4000-8000-000000000201', '+34611220001', 'open');

SELECT is(
  (SELECT count(*)::int FROM public.automation_trigger_runs
    WHERE organization_id = 'c5000000-0000-4000-8000-00000000000a'),
  0,
  'T8: with the rule disabled, a new conversation creates no run');

SELECT is(
  (SELECT count(*)::int FROM pgmq.q_automation_triggers),
  0,
  'T9: and nothing is enqueued');

-- --- Enabled: exactly one queued run and one metadata-only message ---------------

UPDATE public.automation_rules SET enabled = true WHERE id = 'c5000000-0000-4000-8000-000000000301';

INSERT INTO public.conversations (id, organization_id, whatsapp_connection_id, contact_phone, status) VALUES
  ('c5000000-0000-4000-8000-000000000402', 'c5000000-0000-4000-8000-00000000000a',
   'c5000000-0000-4000-8000-000000000201', '+34611220002', 'open');

SELECT is(
  (SELECT status FROM public.automation_trigger_runs
    WHERE rule_id = 'c5000000-0000-4000-8000-000000000301'
      AND conversation_id = 'c5000000-0000-4000-8000-000000000402'),
  'queued',
  'T10: the enabled rule turns the new conversation into one queued run');

SELECT is(
  (SELECT count(*)::int FROM pgmq.q_automation_triggers),
  1,
  'T11: exactly one message is enqueued');

SELECT is(
  (SELECT message->>'organization_id' FROM pgmq.q_automation_triggers LIMIT 1),
  'c5000000-0000-4000-8000-00000000000a',
  'T12: the payload names the organization');

SELECT ok(
  (SELECT (message ? 'run_id') AND (message ? 'rule_id') AND NOT (message ? 'body_text') AND NOT (message ? 'contact_phone')
     FROM pgmq.q_automation_triggers LIMIT 1),
  'T13: the payload is metadata only — ids, never message content or contact data');

SELECT throws_ok(
  $$INSERT INTO public.automation_trigger_runs (organization_id, rule_id, conversation_id)
    VALUES ('c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-000000000301',
            'c5000000-0000-4000-8000-000000000402')$$,
  '23505',
  'duplicate key value violates unique constraint "automation_trigger_runs_rule_conversation_unique"',
  'T14: one run per (rule, conversation) — the idempotency guard the trigger relies on');

-- --- The other organization: no rule, no runs -------------------------------------

INSERT INTO public.conversations (id, organization_id, whatsapp_connection_id, contact_phone, status) VALUES
  ('c5000000-0000-4000-8000-000000000403', 'c5000000-0000-4000-8000-00000000000b',
   'c5000000-0000-4000-8000-000000000202', '+34611220003', 'open');

SELECT is(
  (SELECT count(*)::int FROM public.automation_trigger_runs
    WHERE organization_id = 'c5000000-0000-4000-8000-00000000000b'),
  0,
  'T15: an org with no rule gets no runs');

-- --- Runs are system-written -------------------------------------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c5000000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
SELECT throws_ok(
  $$INSERT INTO public.automation_trigger_runs (organization_id, rule_id, conversation_id)
    VALUES ('c5000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-000000000301',
            'c5000000-0000-4000-8000-000000000401')$$,
  '42501',
  'permission denied for table automation_trigger_runs',
  'T16: no authenticated role can insert a run');
SELECT throws_ok(
  $$UPDATE public.automation_trigger_runs SET status = 'drafted'
     WHERE conversation_id = 'c5000000-0000-4000-8000-000000000402'$$,
  '42501',
  'permission denied for table automation_trigger_runs',
  'T17: no authenticated role can update a run — drafting is the system''s act, never a client''s');

SELECT set_config('request.jwt.claims', '{"sub":"c5000000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
SELECT is(
  (SELECT count(*)::int FROM public.automation_trigger_runs),
  0,
  'T18: the other org''s owner sees none of org A''s runs');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
