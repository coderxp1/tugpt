#!/usr/bin/env python3
"""
Hosted-compatible concurrency probes (paul 2026-12-11 §2 addition).

The two shipped race files (supabase/race-tests/*.test.sql) prove their
invariants through a dblink self-connection, which PostgreSQL only
permits for a superuser or a password-authenticated session -- and the
shipped files additionally hard-require rolsuper. Hosted Supabase has
no customer superuser, so those files can never execute there (they
run, by approved venue change, against the disposable local image).

These probes prove the SAME invariants on a hosted-shaped database
through hosted-legal means: genuine parallel client sessions over TCP
with password authentication, executed as the hosted `postgres` role
(rolsuper=false, rolbypassrls=true, rolcreaterole=true) and as the
broker login (a member of connect_broker). No dblink, no superuser,
no session trick. Every probe races the REAL production functions
(public.enqueue_media_job / submit_media_job / begin_media_submission /
resolve_media_submission_uncertain, and the broker nonce table via the
exact INSERT the broker's PostgresNonceStore issues).

Synchronization is deterministic: holder/races are orchestrated by
threading.Barrier plus observed lock waits (pg_locks / pg_stat_activity
polling with a hard timeout). No sleep decides an outcome; every
assertion is an exact count or an exact SQLSTATE.

Required environment (the harness FAILS CLOSED if either is absent --
there is no skip path):
  HOSTED_PROBE_ADMIN_URL   hosted-shape postgres login (fixtures and
                           the media RPCs; tenant identity is carried
                           by the RPCs' user/org parameters, exactly as
                           in the shipped race files)
  HOSTED_PROBE_BROKER_URL  a login that is a member of connect_broker

Output is TAP; exit status is non-zero if any check fails.
"""
import os, sys, threading, time, uuid
import psycopg2

ADMIN_URL = os.environ.get("HOSTED_PROBE_ADMIN_URL")
BROKER_URL = os.environ.get("HOSTED_PROBE_BROKER_URL")
if not ADMIN_URL or not BROKER_URL:
    print("Bail out! HOSTED_PROBE_ADMIN_URL and HOSTED_PROBE_BROKER_URL are required (fail-closed: no skip path).")
    sys.exit(2)

passed = 0
failed = 0
check_no = 0
failures = []

def check(desc, ok, detail=""):
    global passed, failed, check_no
    check_no += 1
    if ok:
        passed += 1
        print(f"ok {check_no} - {desc}")
    else:
        failed += 1
        print(f"not ok {check_no} - {desc} ({detail})")
        failures.append(desc)

def admin_conn():
    return psycopg2.connect(ADMIN_URL)

def sqlstate(err):
    return getattr(err, "pgcode", None) or str(err)

# ---------------------------------------------------------------------------
# Fixture helpers (mirror the shipped race files' fixtures, committed)
# ---------------------------------------------------------------------------

def make_org(cur, org_id, user_id, email, slug, with_quota=None):
    cur.execute("INSERT INTO public.organizations(id,name,slug) VALUES (%s,%s,%s)",
                (org_id, f"Probe Org {slug}", slug))
    cur.execute(
        """INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password,
             email_confirmed_at, created_at, updated_at, raw_app_meta_data,
             raw_user_meta_data, is_super_admin, confirmation_token, recovery_token,
             email_change_token_new, email_change)
           VALUES ('00000000-0000-0000-0000-000000000000',%s,'authenticated','authenticated',%s,'',
             '2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
           ON CONFLICT (id) DO NOTHING""", (user_id, email))
    cur.execute("INSERT INTO public.profiles(id,email) VALUES (%s,%s) ON CONFLICT (id) DO NOTHING",
                (user_id, email))
    cur.execute("INSERT INTO public.organization_members(organization_id,user_id,role) VALUES (%s,%s,'owner')",
                (org_id, user_id))
    cur.execute("INSERT INTO public.feature_flags(organization_id,key,is_enabled) VALUES (%s,'media_generation',true)",
                (org_id,))
    cur.execute(
        """INSERT INTO public.feature_flags(organization_id,key,is_enabled)
           SELECT NULL,'media_generation',true
           WHERE NOT EXISTS (SELECT 1 FROM public.feature_flags
                             WHERE organization_id IS NULL AND key='media_generation')""")
    if with_quota is not None:
        cur.execute("INSERT INTO public.media_quotas(organization_id,daily_gpu_seconds_limit) VALUES (%s,%s)",
                    (org_id, with_quota))

def cleanup_org(cur, org_id):
    """Remove everything the probes created under an org, then
    soft-delete the org itself. Organizations are soft-delete-only by
    design (trigger_soft_delete_organizations) and the last-owner
    trigger forbids deleting the owner member row, so -- exactly like
    the broker contract fixtures -- the org/member/profile/user rows
    remain as inert tombstones; all probe-owned state (jobs, queue
    messages, quotas, flags) is removed."""
    cur.execute("SELECT pgmq_msg_id FROM public.media_generation_jobs WHERE organization_id=%s", (org_id,))
    for (msg_id,) in cur.fetchall():
        if msg_id is not None:
            cur.execute("SELECT pgmq.delete('media_jobs', %s)", (msg_id,))
    cur.execute("DELETE FROM public.media_generation_jobs WHERE organization_id=%s", (org_id,))
    cur.execute("DELETE FROM public.media_quotas WHERE organization_id=%s", (org_id,))
    cur.execute("DELETE FROM public.feature_flags WHERE organization_id=%s AND key='media_generation'", (org_id,))
    cur.execute("UPDATE public.organizations SET deleted_at=now() WHERE id=%s", (org_id,))

def fresh_ids():
    return str(uuid.uuid4()), str(uuid.uuid4())

def wait_until_blocked(observer, pid, timeout_s=15):
    """Poll until backend `pid` is observed waiting on a lock. This only
    OBSERVES state -- the holder has not committed, so the blocked
    session's outcome is already determined by the lock, not by timing."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        with observer.cursor() as cur:
            cur.execute(
                """SELECT EXISTS(
                     SELECT 1 FROM pg_locks WHERE pid=%s AND NOT granted)
                   OR EXISTS(
                     SELECT 1 FROM pg_stat_activity
                     WHERE pid=%s AND wait_event_type='Lock')""", (pid, pid))
            if cur.fetchone()[0]:
                return True
        time.sleep(0.025)
    return False

def backend_pid(conn):
    with conn.cursor() as cur:
        cur.execute("SELECT pg_backend_pid()")
        return cur.fetchone()[0]

# ---------------------------------------------------------------------------
# H1 -- one active job per org under a genuine two-session race
#       (hosted mapping of media_concurrency_race.test.sql D3a-D3d)
# ---------------------------------------------------------------------------

def test_h1():
    print("# H1: two sessions race enqueue_media_job on one org (D3 mapping)")
    org, user = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org, user, f"hprobe-d-{org[:8]}@example.com", f"hprobe-org-d-{org[:8]}")
    setup.commit()

    a = admin_conn(); a.autocommit = False
    b = admin_conn(); b.autocommit = False
    obs = admin_conn()
    out = {}
    def run_a():
        with a.cursor() as cur:
            cur.execute("SELECT job_id, pgmq_msg_id FROM public.enqueue_media_job(%s,%s,'image','Un cartel','{}'::jsonb,'hprobe-a')",
                        (user, org))
            out["a"] = cur.fetchone()
        out["a_ready"] = True
    def run_b():
        try:
            with b.cursor() as cur:
                cur.execute("SELECT job_id, pgmq_msg_id FROM public.enqueue_media_job(%s,%s,'image','Un video','{}'::jsonb,'hprobe-b')",
                            (user, org))
                out["b"] = cur.fetchone()
            b.commit()
        except Exception as e:
            b.rollback()
            out["b_err"] = sqlstate(e)
    ta = threading.Thread(target=run_a); ta.start(); ta.join(timeout=20)
    check("H1: session A enqueue returns while holding its transaction", out.get("a_ready") is True and out.get("a") is not None, f"got {out.get('a')}")
    b_pid = backend_pid(b)
    tb = threading.Thread(target=run_b); tb.start()
    blocked = wait_until_blocked(obs, b_pid)
    check("H1: session B is observed blocked on the one-active-per-org index", blocked)
    a.commit()  # releasing A determines B's outcome: unique_violation -> P3M09
    tb.join(timeout=20)
    check("H1: B finished after A committed", not tb.is_alive())
    check("D3a/H1: loser of the genuine two-session race gets P3M09", out.get("b_err") == "P3M09", f"got {out.get('b_err')}")
    with obs.cursor() as cur:
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE organization_id=%s AND status IN ('queued','processing')", (org,))
        active = cur.fetchone()[0]
        cur.execute("SELECT id FROM public.media_generation_jobs WHERE organization_id=%s AND status IN ('queued','processing') LIMIT 1", (org,))
        row = cur.fetchone()
        survivor = str(row[0]) if row else None
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE idempotency_key='hprobe-b'")
        loser_rows = cur.fetchone()[0]
    check("D3b/H1: exactly one job survives the race", active == 1, f"got {active}")
    check("D3c/H1: the survivor is the session that committed first", survivor == str(out["a"][0]), f"survivor {survivor} vs A {out['a'][0]}")
    check("D3d/H1: the loser's job row never materialized", loser_rows == 0, f"got {loser_rows}")
    with setup.cursor() as cur:
        cleanup_org(cur, org)
    setup.commit()
    a.close(); b.close(); obs.close(); setup.close()

# ---------------------------------------------------------------------------
# H1b -- concurrent DUPLICATE submissions (same org, same idempotency key,
#        identical request): exactly one job, both callers get its id.
# ---------------------------------------------------------------------------

def test_h1b():
    print("# H1b: concurrent duplicate submissions with the same idempotency key")
    org, user = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org, user, f"hprobe-dup-{org[:8]}@example.com", f"hprobe-org-dup-{org[:8]}")
    setup.commit()

    barrier = threading.Barrier(2)
    results = [None, None]
    errors = [None, None]
    def worker(idx):
        conn = admin_conn()
        try:
            barrier.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute("SELECT job_id, already_exists, pgmq_msg_id FROM public.enqueue_media_job(%s,%s,'image','Mismo cartel','{}'::jsonb,'hprobe-dup')",
                            (user, org))
                results[idx] = cur.fetchone()
            conn.commit()
        except Exception as e:
            conn.rollback(); errors[idx] = sqlstate(e)
        finally:
            conn.close()
    ts = [threading.Thread(target=worker, args=(i,)) for i in range(2)]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H1b: neither duplicate submission errors", errors == [None, None], f"got {errors}")
    ok_rows = [r for r in results if r]
    check("H1b: both callers return the same job id", len(ok_rows) == 2 and str(ok_rows[0][0]) == str(ok_rows[1][0]), f"got {results}")
    check("H1b: exactly one caller is the creator (already_exists=false), the other is the replay",
          len(ok_rows) == 2 and sorted(bool(r[1]) for r in ok_rows) == [False, True], f"got {results}")
    with setup.cursor() as cur:
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE organization_id=%s AND idempotency_key='hprobe-dup'", (org,))
        n = cur.fetchone()[0]
        # Queue rows carry no job column; the enqueue body embeds the
        # job id in the message payload (mediaJobId / requestId), so
        # count only this job's messages, not the whole shared queue.
        cur.execute("SELECT count(*) FROM pgmq.q_media_jobs WHERE message::text LIKE %s",
                    (f"%{ok_rows[0][0]}%",))
        qn = cur.fetchone()[0]
    check("H1b: exactly one job row exists for the duplicated key", n == 1, f"got {n}")
    check("H1b: exactly one queue message exists for the job (no double-enqueue)", qn == 1, f"got {qn}")
    with setup.cursor() as cur:
        cleanup_org(cur, org)
    setup.commit(); setup.close()

# ---------------------------------------------------------------------------
# H2 -- quota check-then-enqueue atomicity under a genuine race
#       (hosted mapping of media_quota_race.test.sql C1-C5)
# ---------------------------------------------------------------------------

def test_h2():
    print("# H2: two sessions race submit_media_job against a tight budget (C mapping)")
    org, user = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org, user, f"hprobe-q-{org[:8]}@example.com", f"hprobe-org-q-{org[:8]}", with_quota=550)
    setup.commit()

    a = admin_conn(); a.autocommit = False
    b = admin_conn(); b.autocommit = False
    obs = admin_conn()
    out = {}
    def run_a():
        with a.cursor() as cur:
            cur.execute("SELECT job_id, pgmq_msg_id FROM public.submit_media_job(%s,%s,'video','Un video','{\"lane\":\"lightning\"}'::jsonb,'hprobe-qa')",
                        (user, org))
            out["a"] = cur.fetchone()
        out["a_ready"] = True
    def run_b():
        try:
            with b.cursor() as cur:
                cur.execute("SELECT job_id FROM public.submit_media_job(%s,%s,'video','Un video','{\"lane\":\"quality\"}'::jsonb,'hprobe-qb')",
                            (user, org))
                out["b"] = cur.fetchone()
            b.commit()
        except Exception as e:
            b.rollback()
            out["b_err"] = sqlstate(e)
    ta = threading.Thread(target=run_a); ta.start(); ta.join(timeout=20)
    check("H2: session A submit returns while holding the quota advisory lock", out.get("a_ready") is True and out.get("a") is not None, f"got {out.get('a')}")
    b_pid = backend_pid(b)
    tb = threading.Thread(target=run_b); tb.start()
    blocked = wait_until_blocked(obs, b_pid)
    check("H2: session B is observed blocked behind A's quota advisory lock", blocked)
    a.commit()
    tb.join(timeout=20)
    check("H2: B finished after A committed", not tb.is_alive())
    check("C1/H2: the loser gets P3M16 (quota), not P3M09", out.get("b_err") == "P3M16", f"got {out.get('b_err')}")
    with obs.cursor() as cur:
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE organization_id=%s", (org,))
        job_ct = cur.fetchone()[0]
        cur.execute("""SELECT coalesce(sum(private.media_lane_gpu_seconds(
                         CASE WHEN kind='image' THEN 'image' ELSE coalesce(params->>'lane','lightning') END)),0)::int
                       FROM public.media_generation_jobs WHERE organization_id=%s AND status <> 'skipped'""", (org,))
        gpu = cur.fetchone()[0]
        cur.execute("SELECT coalesce(params->>'lane','lightning') FROM public.media_generation_jobs WHERE organization_id=%s LIMIT 1", (org,))
        row = cur.fetchone(); lane = row[0] if row else None
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE idempotency_key='hprobe-qb'")
        loser_rows = cur.fetchone()[0]
    check("C2/H2: exactly one job survives the concurrent race", job_ct == 1, f"got {job_ct}")
    check("C3/H2: total admitted GPU-s is exactly the winner's 100 (<= 550 budget)", gpu == 100, f"got {gpu}")
    check("C4/H2: the survivor is the session that committed first (lightning)", lane == "lightning", f"got {lane}")
    check("C5/H2: the loser's job row never materialized", loser_rows == 0, f"got {loser_rows}")
    with setup.cursor() as cur:
        cleanup_org(cur, org)
    setup.commit()
    a.close(); b.close(); obs.close(); setup.close()

# ---------------------------------------------------------------------------
# H3 -- concurrent duplicate begin_media_submission on one job:
#       the FOR UPDATE serialization admits exactly one first attempt.
# ---------------------------------------------------------------------------

def _processing_job(cur, org, user, key):
    cur.execute("SELECT job_id FROM public.enqueue_media_job(%s,%s,'image','Cartel','{}'::jsonb,%s)", (user, org, key))
    job_id = cur.fetchone()[0]
    cur.execute("UPDATE public.media_generation_jobs SET status='processing', started_at=now() WHERE id=%s", (job_id,))
    return job_id

def test_h3():
    print("# H3: concurrent duplicate begin_media_submission (submission idempotency)")
    org, user = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org, user, f"hprobe-sub-{org[:8]}@example.com", f"hprobe-org-sub-{org[:8]}")
        job_id = _processing_job(cur, org, user, "hprobe-sub-1")
    setup.commit()

    barrier = threading.Barrier(2)
    outcomes = [None, None]
    def worker(idx):
        conn = admin_conn()
        try:
            barrier.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute("SELECT public.begin_media_submission(%s, '{\"provider\":\"hosted-probe\"}'::jsonb)", (job_id,))
            conn.commit(); outcomes[idx] = "ok"
        except Exception as e:
            conn.rollback(); outcomes[idx] = sqlstate(e)
        finally:
            conn.close()
    ts = [threading.Thread(target=worker, args=(i,)) for i in range(2)]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H3: exactly one concurrent begin succeeds", outcomes.count("ok") == 1, f"got {outcomes}")
    check("H3: the losing begin is refused with P3M11 (no second submission)", outcomes.count("P3M11") == 1, f"got {outcomes}")
    with setup.cursor() as cur:
        cur.execute("SELECT submission_attempt->>'attempt_no', jsonb_array_length(coalesce(submission_attempt->'history','[]'::jsonb)) FROM public.media_generation_jobs WHERE id=%s", (job_id,))
        attempt_no, hist_len = cur.fetchone()
    check("H3: exactly one attempt is recorded (attempt_no = 1, empty history)", attempt_no == "1" and hist_len == 0, f"got attempt_no={attempt_no} history={hist_len}")
    with setup.cursor() as cur:
        cleanup_org(cur, org)
    setup.commit(); setup.close()

# ---------------------------------------------------------------------------
# H4 -- concurrent duplicate resolution of an uncertain submission:
#       the single-use resubmit authorization is spent exactly once.
# ---------------------------------------------------------------------------

def test_h4():
    print("# H4: concurrent resolve_media_submission_uncertain (single-use authorization)")
    org, user = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org, user, f"hprobe-unc-{org[:8]}@example.com", f"hprobe-org-unc-{org[:8]}")
        job_id = _processing_job(cur, org, user, "hprobe-unc-1")
        # Arrange the uncertain state: an attempt was begun, its provider
        # id never recorded, and the job was marked uncertain (the state
        # migration 20261129000017's mark path produces).
        cur.execute("SELECT public.begin_media_submission(%s, '{\"provider\":\"hosted-probe\"}'::jsonb)", (job_id,))
        try:
            cur.execute("""UPDATE public.media_generation_jobs
                           SET status='submission_uncertain', submission_uncertain_at=now()
                           WHERE id=%s""", (job_id,))
        except Exception as e:
            setup.rollback()
            check("H4: the submission_uncertain state is reachable (mark path can store it)",
                  False, f"arranging the state raised {sqlstate(e)} -- the status vocabulary refuses it")
            with setup.cursor() as cur2:
                cleanup_org(cur2, org)
            setup.commit(); setup.close()
            return
    setup.commit()

    barrier = threading.Barrier(2)
    outcomes = [None, None]
    def worker(idx):
        conn = admin_conn()
        try:
            barrier.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute("SELECT public.resolve_media_submission_uncertain(%s,'resubmit_authorized','hprobe-operator','one authorized resubmit')", (job_id,))
            conn.commit(); outcomes[idx] = "ok"
        except Exception as e:
            conn.rollback(); outcomes[idx] = sqlstate(e)
        finally:
            conn.close()
    ts = [threading.Thread(target=worker, args=(i,)) for i in range(2)]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H4: exactly one concurrent resolution succeeds", outcomes.count("ok") == 1, f"got {outcomes}")
    check("H4: the losing resolution is refused with P3M11 (authorization not spent twice)", outcomes.count("P3M11") == 1, f"got {outcomes}")
    with setup.cursor() as cur:
        cur.execute("SELECT status, submission_attempt->>'authorized_resubmit' FROM public.media_generation_jobs WHERE id=%s", (job_id,))
        status, auth = cur.fetchone()
    check("H4: job returns to processing with exactly one live authorization", status == "processing" and auth == "true", f"got status={status} authorized_resubmit={auth}")

    # H4b: the spent authorization admits exactly one new begin.
    barrier2 = threading.Barrier(2)
    outcomes2 = [None, None]
    def worker2(idx):
        conn = admin_conn()
        try:
            barrier2.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute("SELECT public.begin_media_submission(%s, '{\"provider\":\"hosted-probe\",\"retry\":true}'::jsonb)", (job_id,))
            conn.commit(); outcomes2[idx] = "ok"
        except Exception as e:
            conn.rollback(); outcomes2[idx] = sqlstate(e)
        finally:
            conn.close()
    ts = [threading.Thread(target=worker2, args=(i,)) for i in range(2)]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H4b: exactly one begin spends the authorization", outcomes2.count("ok") == 1, f"got {outcomes2}")
    check("H4b: the second begin is refused with P3M11", outcomes2.count("P3M11") == 1, f"got {outcomes2}")
    with setup.cursor() as cur:
        # consumed_authorization is the authorization object resolve
        # stamped on the prior attempt ({by, at, note}); the resolution
        # string itself lives in uncertainty_resolution.
        cur.execute("SELECT (submission_attempt->>'attempt_no'), (submission_attempt->>'authorized_resubmit'), (submission_attempt->'consumed_authorization'->>'by'), (uncertainty_resolution->>'resolution') FROM public.media_generation_jobs WHERE id=%s", (job_id,))
        attempt_no, auth2, consumed_by, resolution = cur.fetchone()
    check("H4b: the spending attempt is attempt 2, authorization consumed and stamped",
          attempt_no == "2" and auth2 == "false" and consumed_by == "hprobe-operator" and resolution == "resubmit_authorized",
          f"got attempt_no={attempt_no} authorized_resubmit={auth2} consumed_by={consumed_by} resolution={resolution}")
    with setup.cursor() as cur:
        cleanup_org(cur, org)
    setup.commit(); setup.close()

# ---------------------------------------------------------------------------
# H5 -- cross-tenant simultaneity: two tenants' legitimate work proceeds
#       in parallel while a concurrent cross-tenant attempt is refused.
# ---------------------------------------------------------------------------

def test_h5():
    print("# H5: cross-tenant concurrent writes (tenant isolation under simultaneity)")
    org_a, user_a = fresh_ids()
    org_b, user_b = fresh_ids()
    setup = admin_conn()
    with setup.cursor() as cur:
        make_org(cur, org_a, user_a, f"hprobe-ta-{org_a[:8]}@example.com", f"hprobe-org-ta-{org_a[:8]}")
        make_org(cur, org_b, user_b, f"hprobe-tb-{org_b[:8]}@example.com", f"hprobe-org-tb-{org_b[:8]}")
    setup.commit()

    barrier = threading.Barrier(3)
    outcomes = {}
    def worker(name, user, org, key):
        conn = admin_conn()
        try:
            barrier.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute("SELECT job_id, already_exists FROM public.enqueue_media_job(%s,%s,'image','Cartel','{}'::jsonb,%s)",
                            (user, org, key))
                outcomes[name] = ("ok", str(cur.fetchone()[0]))
            conn.commit()
        except Exception as e:
            conn.rollback(); outcomes[name] = ("err", sqlstate(e))
        finally:
            conn.close()
    ts = [
        threading.Thread(target=worker, args=("legit_a", user_a, org_a, "hprobe-ta-1")),
        threading.Thread(target=worker, args=("legit_b", user_b, org_b, "hprobe-tb-1")),
        threading.Thread(target=worker, args=("cross", user_a, org_b, "hprobe-x-1")),
    ]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H5: tenant A's legitimate concurrent enqueue succeeds", outcomes.get("legit_a", (None,))[0] == "ok", f"got {outcomes.get('legit_a')}")
    check("H5: tenant B's legitimate concurrent enqueue succeeds (tenants do not block each other)", outcomes.get("legit_b", (None,))[0] == "ok", f"got {outcomes.get('legit_b')}")
    check("H5: the simultaneous cross-tenant attempt is refused with P3M13 (MEDIA_TENANT_MISMATCH)",
          outcomes.get("cross") == ("err", "P3M13"), f"got {outcomes.get('cross')}")
    with setup.cursor() as cur:
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE organization_id=%s AND status IN ('queued','processing')", (org_a,))
        na = cur.fetchone()[0]
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE organization_id=%s AND status IN ('queued','processing')", (org_b,))
        nb = cur.fetchone()[0]
        cur.execute("SELECT count(*) FROM public.media_generation_jobs WHERE idempotency_key='hprobe-x-1'")
        nx = cur.fetchone()[0]
    check("H5: each tenant ends with exactly its own one active job", na == 1 and nb == 1, f"got A={na} B={nb}")
    check("H5: no job row exists from the cross-tenant attempt", nx == 0, f"got {nx}")
    with setup.cursor() as cur:
        cleanup_org(cur, org_a); cleanup_org(cur, org_b)
    setup.commit(); setup.close()

# ---------------------------------------------------------------------------
# H6 -- broker nonce table: the exact INSERT PostgresNonceStore issues,
#       raced by 8 parallel broker-login sessions on one (caller, nonce).
#       (The full consume protocol, incl. the expired-leftover retry, is
#       raced through the real class in the TS probe suite.)
# ---------------------------------------------------------------------------

NONCE_INSERT_SQL = """
INSERT INTO public.broker_request_nonces (caller, nonce, expires_at)
VALUES (%s, %s, now() + make_interval(secs => %s))
ON CONFLICT (caller, nonce) DO NOTHING
RETURNING nonce"""

def test_h6():
    print("# H6: broker nonce consume race at the storage layer (broker login sessions)")
    caller = "hprobe"
    nonce = "hprobe-nonce-" + uuid.uuid4().hex
    n = 8
    barrier = threading.Barrier(n)
    rowcounts = [None] * n
    errors = [None] * n
    def worker(idx):
        conn = psycopg2.connect(BROKER_URL)
        try:
            barrier.wait(timeout=10)
            with conn.cursor() as cur:
                cur.execute(NONCE_INSERT_SQL, (caller, nonce, 120))
                rowcounts[idx] = cur.rowcount
            conn.commit()
        except Exception as e:
            conn.rollback(); errors[idx] = sqlstate(e)
        finally:
            conn.close()
    ts = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    for t in ts: t.start()
    for t in ts: t.join(timeout=30)
    check("H6: no racer errors", errors == [None] * n, f"got {errors}")
    check("H6: exactly one of 8 concurrent consumes wins the nonce", rowcounts.count(1) == 1, f"got {rowcounts}")
    check("H6: the other 7 are replays (insert suppressed by ON CONFLICT)", rowcounts.count(0) == n - 1, f"got {rowcounts}")
    # Round 2: a later consume of the same (caller, nonce) is a replay.
    conn = psycopg2.connect(BROKER_URL)
    with conn.cursor() as cur:
        cur.execute(NONCE_INSERT_SQL, (caller, nonce, 120))
        rc2 = cur.rowcount
        cur.execute("SELECT count(*) FROM public.broker_request_nonces WHERE caller=%s AND nonce=%s", (caller, nonce))
        rows = cur.fetchone()[0]
        cur.execute("DELETE FROM public.broker_request_nonces WHERE caller=%s AND nonce=%s", (caller, nonce))
    conn.commit(); conn.close()
    check("H6: a subsequent consume of the same nonce is a replay (0 rows)", rc2 == 0, f"got {rc2}")
    check("H6: exactly one nonce row exists after the race", rows == 1, f"got {rows}")

if __name__ == "__main__":
    print("TAP version 13")
    tests = [test_h1, test_h1b, test_h2, test_h3, test_h4, test_h5, test_h6]
    for t in tests:
        try:
            t()
        except Exception as e:
            check(f"{t.__name__} completed without harness error", False, f"{type(e).__name__}: {e}")
    print(f"1..{check_no}")
    print(f"# {passed} passed, {failed} failed")
    if failures:
        print("# FAILURES:")
        for f in failures:
            print(f"#   - {f}")
    sys.exit(1 if failed else 0)
