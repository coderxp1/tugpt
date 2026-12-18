-- whatsapp_connection_provider.test.sql
--
-- Migration 20261129000049: the provider discriminator on
-- whatsapp_connections (OpenWA provider contract, Agent 2).
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. THE COLUMN SHAPE (C1-C5). provider exists, is TEXT, is NOT NULL,
--      defaults to 'meta', and carries the index that provider-scoped
--      resolution reads.
--
--   2. THE BACKFILL IS TRUTHFUL (B1-B2). A connection written in the
--      exact pre-migration shape -- every column the old code wrote, no
--      provider -- reads back 'meta', because every such row IS a Meta
--      connection (see the migration header for the evidence). And the
--      default is a property of the column, not a one-off UPDATE: a row
--      written later in the old shape also reads 'meta'.
--
--   3. THE VOCABULARY IS CLOSED (V1-V3). 'openwa' is writable (the
--      second provider the discriminator exists for), 'meta' is
--      writable explicitly, and anything else is refused by the named
--      CHECK constraint -- a third provider is a migration, not a typo.
--
--   4. NOTHING EXISTING MOVED (X1-X4). The pre-existing guarantees on
--      the table still fire after the new column lands: the global
--      uniqueness of provider_phone_number_id (now exercised across
--      providers: an OpenWA row may not reuse a Meta identifier), the
--      status vocabulary, RLS still enabled, and the row written in
--      group 2 is byte-for-byte the row the old code would have read
--      (status default 'pending' included).

BEGIN;
SELECT plan(14);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-4900-0000-0000-000000000001', 'Provider Org', 'provider-org-049');

INSERT INTO public.business_profiles (id, organization_id, display_name) VALUES
  ('bbbbbbbb-4900-0000-0000-000000000001', 'aaaaaaaa-4900-0000-0000-000000000001', 'Recepción');

-- --- C: the column shape ------------------------------------------------------

SELECT has_column(
  'public', 'whatsapp_connections', 'provider',
  'C1: whatsapp_connections.provider exists');

SELECT col_type_is(
  'public', 'whatsapp_connections', 'provider', 'text',
  'C2: provider is TEXT');

SELECT col_not_null(
  'public', 'whatsapp_connections', 'provider',
  'C3: provider is NOT NULL');

SELECT is(
  (SELECT column_default FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'whatsapp_connections'
      AND column_name = 'provider'),
  '''meta''::text',
  'C4: provider defaults to ''meta''');

SELECT has_index(
  'public', 'whatsapp_connections', 'idx_whatsapp_connections_provider_identifier',
  'C5: the provider/identifier index exists');

-- --- B: the backfill is truthful ----------------------------------------------
-- Written in exactly the pre-migration column shape: no provider column
-- named, because the code that wrote every existing row named none.

INSERT INTO public.whatsapp_connections (
  id, organization_id, business_profile_id, phone_number, provider_phone_number_id
) VALUES (
  'cccccccc-4900-0000-0000-000000000001', 'aaaaaaaa-4900-0000-0000-000000000001',
  'bbbbbbbb-4900-0000-0000-000000000001', '+34600000049', 'meta-pnid-049'
);

SELECT is(
  (SELECT provider FROM public.whatsapp_connections
    WHERE id = 'cccccccc-4900-0000-0000-000000000001'),
  'meta',
  'B1: a row written in the pre-migration shape reads provider ''meta''');

SELECT is(
  (SELECT status FROM public.whatsapp_connections
    WHERE id = 'cccccccc-4900-0000-0000-000000000001'),
  'pending',
  'B2: the same row keeps its pre-migration status default ''pending''');

-- --- V: the vocabulary is closed ----------------------------------------------

INSERT INTO public.whatsapp_connections (
  id, organization_id, business_profile_id, phone_number,
  provider_phone_number_id, provider, status
) VALUES (
  'cccccccc-4900-0000-0000-000000000002', 'aaaaaaaa-4900-0000-0000-000000000001',
  'bbbbbbbb-4900-0000-0000-000000000001', '+34600000050', 'openwa-session-049',
  'openwa', 'pending'
);

SELECT is(
  (SELECT provider FROM public.whatsapp_connections
    WHERE id = 'cccccccc-4900-0000-0000-000000000002'),
  'openwa',
  'V1: an ''openwa'' connection is writable and reads back ''openwa''');

SELECT throws_ok(
  $$INSERT INTO public.whatsapp_connections (
      organization_id, business_profile_id, phone_number,
      provider_phone_number_id, provider
    ) VALUES (
      'aaaaaaaa-4900-0000-0000-000000000001', 'bbbbbbbb-4900-0000-0000-000000000001',
      '+34600000051', 'bogus-pnid-049', 'twilio'
    )$$,
  '23514',
  NULL,
  'V2: a provider outside the vocabulary is refused (check violation)');

SELECT is(
  (SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_connections'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%provider%meta%openwa%'),
  'whatsapp_connections_provider_vocabulary',
  'V3: the refusal comes from the named vocabulary constraint');

-- --- X: nothing existing moved --------------------------------------------------

SELECT throws_ok(
  $$INSERT INTO public.whatsapp_connections (
      organization_id, business_profile_id, phone_number,
      provider_phone_number_id, provider
    ) VALUES (
      'aaaaaaaa-4900-0000-0000-000000000001', 'bbbbbbbb-4900-0000-0000-000000000001',
      '+34600000052', 'meta-pnid-049', 'openwa'
    )$$,
  '23505',
  NULL,
  'X1: provider_phone_number_id stays globally unique across providers');

SELECT throws_ok(
  $$INSERT INTO public.whatsapp_connections (
      organization_id, business_profile_id, phone_number,
      provider_phone_number_id, status
    ) VALUES (
      'aaaaaaaa-4900-0000-0000-000000000001', 'bbbbbbbb-4900-0000-0000-000000000001',
      '+34600000053', 'other-pnid-049', 'bogus'
    )$$,
  '23514',
  NULL,
  'X2: the pre-existing status vocabulary still refuses unknown values');

SELECT ok(
  (SELECT relrowsecurity FROM pg_class
    WHERE oid = 'public.whatsapp_connections'::regclass),
  'X3: RLS is still enabled on whatsapp_connections');

SELECT is(
  (SELECT count(*)::int FROM public.whatsapp_connections
    WHERE organization_id = 'aaaaaaaa-4900-0000-0000-000000000001'),
  2,
  'X4: only the two valid fixture rows exist; every refused insert left nothing');

SELECT * FROM finish();
ROLLBACK;
