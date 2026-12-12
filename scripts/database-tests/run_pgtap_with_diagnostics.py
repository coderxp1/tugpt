#!/usr/bin/env python3
"""
pgTAP runner with automatic first-failure diagnostics capture (F-29).

WHY THIS EXISTS

F-29 (ENGINEERING-BACKLOG.md BL-01) is an intermittent failure of
supabase/tests/database/transcription_worker_rpcs.test.sql, observed as
assertion 42 (A6: "a job that does not exist cannot be dead-lettered")
failing 82 ok / 1 not ok in a batch run and then passing on every re-run.
It has recurred twice in independent verification runs and has NEVER been
captured with a diagnostic: by the time anyone looks, the run is green
and the evidence is gone. A failure nobody can see cannot be fixed, and
re-running until green is not a diagnosis.

This runner wraps the pgTAP collection (recursive under supabase/tests/,
the same collection `supabase test db` runs -- see the F-30 note in
run-local.sh) and, on the FIRST failing file, automatically captures a
diagnostics bundle BEFORE anything else runs:

  tap-output.txt / tap-stderr.txt   the file's COMPLETE TAP output,
                                     untruncated (not a grep summary)
  failing-assertions.txt             every "not ok" line with its pgTAP
                                     diag block, and the plan accounting
  db-state-before.txt                queue / sequence / failed_jobs state
  db-state-after.txt                 captured immediately BEFORE the file
                                     ran and immediately AFTER it ended
  fixture-identifiers.txt            UUIDs, message keys and temp-table
                                     names extracted from the file itself
  fixture-state.txt                  committed rows matching those
                                     identifiers (see the caveat inside:
                                     the file's own transaction has
                                     rolled back by capture time)
  environment.txt                    executor identity, role attributes,
                                     test-setup SET-membership state
  timing.txt                         wall-clock start/end/duration for
                                     the file, plus DB clocks from the
                                     before/after snapshots
  execution-order.json               every file run so far, in order,
                                     with timings and verdicts

The bundle discriminates the ranked F-29 mechanisms (see
~/workspace/tugpt-handover/F29-INVESTIGATION.md): the pgmq per-queue
msg_id SEQUENCE state before the run is in db-state-before.txt, and
sequence consumption is non-transactional, so it survives the test
file's rollback even though its rows do not.

GATE RULE (paul, 2026-12-11 section 4): a recurrence preserves the
FAILED result. This runner exits non-zero on any failure and NEVER
re-runs a failing file into a green claim. The optional
--diagnose-rerun flag re-runs the single failing file in isolation
purely to attach a labeled comparison run to the bundle; the recorded
suite result remains the failure, and the exit code stays non-zero.

CONNECTION (libpq-style env, same names as supabase/tests/run-local.sh):
  PGHOST (default /tmp)  PGPORT (default 5433)
  PGUSER (default postgres)  PGDATABASE (default tugpt)
  PSQL_BIN (default: psql from PATH)
  PGOPTIONS is set to "-c search_path=public,extensions" unless already
  present in the environment (the hosted model's pgTAP placement).

USAGE
  run_pgtap_with_diagnostics.py [--tests-dir DIR] [--only NAME ...]
      [--evidence-dir DIR] [--continue-on-failure] [--diagnose-rerun]
      [--allow-skips] [--label TEXT]

Exit codes: 0 = every collected file fully passed; 1 = at least one
failure (bundle captured); 2 = environment/configuration error
(fail-closed: no connection, no psql, empty collection).
"""
import argparse, glob, json, os, re, subprocess, sys, time
from datetime import datetime, timezone

# --------------------------------------------------------------------------
# configuration

def repo_root():
    return os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

def build_env():
    env = dict(os.environ)
    env.setdefault("PGHOST", "/tmp")
    env.setdefault("PGPORT", "5433")
    env.setdefault("PGUSER", "postgres")
    env.setdefault("PGDATABASE", "tugpt")
    env.setdefault("PGOPTIONS", "-c search_path=public,extensions")
    return env

PSQL_BASE = None  # set in main

def psql(sql, env, db=None, timeout=120):
    """Run one SQL statement via psql -At; return (rc, stdout, stderr)."""
    cmd = [PSQL_BASE, "-X", "-At", "-q", "-v", "ON_ERROR_STOP=0"]
    if db:
        cmd += ["-d", db]
    cmd += ["-c", sql]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)
    return p.returncode, p.stdout, p.stderr

def psql_file(path, env, timeout=900):
    # -At (tuples-only, unaligned) is load-bearing: without it psql renders
    # each pgTAP SELECT as a formatted table and no TAP line anchors.
    cmd = [PSQL_BASE, "-X", "-At", "-q", "-v", "ON_ERROR_STOP=0", "-f", path]
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, env=env)

# --------------------------------------------------------------------------
# TAP parsing (same accounting as the reviewer harnesses: a file fully
# passes iff plan == executed == ok, notok == 0, no ERROR, no skips)

def parse_tap(text):
    plan = None; ok = 0; notok = []; skips = 0
    lines = text.splitlines()
    for i, line in enumerate(lines):
        m = re.match(r"^1\.\.(\d+)", line)
        if m:
            plan = int(m.group(1)); continue
        m = re.match(r"^(not )?ok\s+(\d+)\s*(.*)$", line)
        if m:
            if m.group(1):
                diag = []
                for nxt in lines[i + 1:]:
                    if nxt.startswith("#"):
                        diag.append(nxt)
                    elif re.match(r"^(not )?ok\s+\d+", nxt) or nxt.startswith("1.."):
                        break
                    else:
                        break
                notok.append({"n": int(m.group(2)), "line": line, "diag": diag})
            else:
                ok += 1
                if "# skip" in m.group(3).lower():
                    skips += 1
    return {"plan": plan, "ok": ok, "notok": notok, "skips": skips,
            "executed": ok + len(notok)}

# --------------------------------------------------------------------------
# database state snapshot. Everything here is a read; queue peeks read the
# queue tables directly and never consume a message.

SNAPSHOT_QUERIES = [
    ("server", """
        SELECT 'version: ' || version()
        UNION ALL SELECT 'session_user: ' || session_user || '  current_user: ' || current_user
        UNION ALL SELECT 'database: ' || current_database()
        UNION ALL SELECT 'now(): ' || now()::text || '  clock_timestamp(): ' || clock_timestamp()::text
        UNION ALL SELECT 'role: rolsuper=' || rolsuper || ' rolbypassrls=' || rolbypassrls
                         || ' rolcreaterole=' || rolcreaterole || ' rolcanlogin=' || rolcanlogin
                    FROM pg_roles WHERE rolname = current_user
    """),
    ("queues (pgmq.list_queues)", "SELECT queue_name || ' created_at=' || created_at::text FROM pgmq.list_queues() ORDER BY queue_name"),
]

def snapshot(env, queues_hint=None):
    """Return snapshot text. queues_hint avoids re-listing queues per section."""
    out = []
    for title, sql in SNAPSHOT_QUERIES:
        rc, so, se = psql(sql, env)
        out.append(f"--- {title} ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
    # queue list
    rc, so, se = psql("SELECT queue_name FROM pgmq.list_queues() ORDER BY queue_name", env)
    queues = [q.strip() for q in so.splitlines() if q.strip()] if rc == 0 else (queues_hint or [])
    for q in queues:
        rc, so, se = psql(
            f"SELECT 'length=' || queue_length || ' total=' || total_messages "
            f"|| ' newest_age_sec=' || coalesce(newest_msg_age_sec::text,'NULL') "
            f"|| ' oldest_age_sec=' || coalesce(oldest_msg_age_sec::text,'NULL') "
            f"|| ' scrape_time=' || scrape_time::text FROM pgmq.metrics('{q}')", env)
        out.append(f"--- metrics: {q} ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
        rc, so, se = psql(
            f"SELECT last_value::text || ' is_called=' || is_called FROM pgmq.q_{q}_msg_id_seq", env)
        out.append(f"--- msg_id sequence: pgmq.q_{q}_msg_id_seq ---\n"
                   + (so.strip() if rc == 0 else 'ERROR: ' + se.strip()))
        for tbl, label in ((f"pgmq.q_{q}", "queue rows (peek, non-consuming)"),
                           (f"pgmq.a_{q}", "archive rows (peek)")):
            rc, so, se = psql(
                f"SELECT msg_id || ' read_ct=' || read_ct || ' enqueued_at=' || enqueued_at::text "
                f"|| ' vt=' || vt::text || ' msg=' || left(message::text, 400) "
                f"FROM {tbl} ORDER BY msg_id LIMIT 50", env)
            out.append(f"--- {label}: {tbl} ---\n"
                       + (so.strip() if rc == 0 else 'ERROR: ' + se.strip()))
    rc, so, se = psql(
        "SELECT queue_name || ': ' || count(*) FROM public.failed_jobs GROUP BY queue_name ORDER BY queue_name", env)
    out.append(f"--- failed_jobs counts by queue ---\n"
               + ((so.strip() or "(no rows)") if rc == 0 else 'ERROR: ' + se.strip()))
    rc, so, se = psql(
        "SELECT id || ' job_type=' || job_type || ' msg_id=' || pgmq_msg_id || ' code=' || error_code "
        "|| ' attempts=' || attempts || ' request_id=' || request_id || ' at=' || created_at::text "
        "FROM public.failed_jobs WHERE queue_name = 'transcription' ORDER BY created_at LIMIT 100", env)
    out.append(f"--- failed_jobs rows: transcription ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
    rc, so, se = psql(
        "SELECT id || ' msg_id=' || coalesce(pgmq_msg_id::text,'NULL') || ' status=' || status "
        "|| ' attempts=' || attempts || ' source_message_id=' || source_message_id::text "
        "|| ' created_at=' || created_at::text FROM public.transcription_jobs ORDER BY created_at DESC LIMIT 20", env)
    out.append(f"--- transcription_jobs (latest 20, committed state) ---\n"
               + (so.strip() if rc == 0 else 'ERROR: ' + se.strip()))
    rc, so, se = psql(
        "SELECT pid || ' ' || usename || ' ' || coalesce(state,'') || ' wait=' || coalesce(wait_event_type,'') "
        "|| '/' || coalesce(wait_event,'') || ' q=' || left(query, 160) FROM pg_stat_activity "
        "WHERE pid <> pg_backend_pid() AND datname = current_database() ORDER BY pid", env)
    out.append(f"--- pg_stat_activity (other backends) ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
    rc, so, se = psql(
        "SELECT locktype || ' ' || coalesce(mode,'') || ' granted=' || granted || ' pid=' || pid "
        "|| ' rel=' || coalesce(relation::regclass::text,'') FROM pg_locks "
        "WHERE NOT granted OR locktype = 'advisory' ORDER BY pid LIMIT 100", env)
    out.append(f"--- pg_locks (ungranted + advisory) ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
    return "\n\n".join(out) + "\n", queues

def environment_text(env):
    parts = []
    for title, sql in [
        ("identity", "SELECT current_user || ' rolsuper=' || rolsuper || ' rolbypassrls=' || rolbypassrls "
                     "|| ' rolcreaterole=' || rolcreaterole FROM pg_roles WHERE rolname = current_user"),
        ("search_path", "SHOW search_path"),
        ("timezone", "SHOW timezone"),
        ("SET-membership self-grants (test-setup step, matrix section 2 item 6)",
         "SELECT r.rolname || ': member=' || pg_has_role(current_user, r.rolname, 'MEMBER') "
         "|| ' set=' || pg_has_role(current_user, r.rolname, 'SET') FROM pg_roles r "
         "WHERE r.rolname IN ('sso_control','connect_broker','tugpt_media_worker') ORDER BY 1"),
    ]:
        rc, so, se = psql(sql, env)
        parts.append(f"--- {title} ---\n{so.strip() if rc == 0 else 'ERROR: ' + se.strip()}")
    parts.append("--- connection env ---\n" + "\n".join(
        f"{k}={env.get(k)}" for k in ("PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PGOPTIONS")))
    return "\n\n".join(parts) + "\n"

UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
KEY_RE = re.compile(r"'((?:wamid|req|media|conn)-[A-Za-z0-9_.\-]+)'")

def fixture_identifiers(path):
    src = open(path, encoding="utf-8", errors="replace").read()
    uuids = sorted(set(UUID_RE.findall(src)))
    keys = sorted(set(KEY_RE.findall(src)))
    temps = sorted(set(re.findall(r"CREATE TEMP TABLE\s+(\w+)", src)))
    funcs = sorted(set(re.findall(r"CREATE FUNCTION pg_temp\.(\w+)", src)))
    lines = [f"source file: {path}", "", "UUID literals:"] + uuids \
        + ["", "message/request keys:"] + keys \
        + ["", "temp tables:"] + temps + ["", "pg_temp functions:"] + funcs
    return "\n".join(lines) + "\n", uuids

def fixture_state(env, uuids):
    parts = ["CAVEAT: the test file runs inside its own transaction and rolls back; "
             "rows below are COMMITTED state only. In-transaction fixture rows are "
             "not visible after the session ends -- the non-transactional evidence "
             "(queue msg_id sequences, metrics totals) is in db-state-before/after.txt."]
    if uuids:
        inlist = ",".join("'%s'" % u for u in uuids)
        for title, sql in [
            ("organizations", f"SELECT id || ' ' || name FROM public.organizations WHERE id IN ({inlist})"),
            ("transcription_jobs by fixture uuid",
             f"SELECT id || ' msg_id=' || coalesce(pgmq_msg_id::text,'NULL') || ' status=' || status "
             f"FROM public.transcription_jobs WHERE id IN ({inlist}) OR source_message_id IN ({inlist})"),
            ("failed_jobs by fixture uuid",
             f"SELECT id || ' msg_id=' || pgmq_msg_id || ' code=' || error_code FROM public.failed_jobs "
             f"WHERE webhook_event_id IN ({inlist})"),
        ]:
            rc, so, se = psql(sql, env)
            parts.append(f"--- {title} ---\n{(so.strip() or '(none)') if rc == 0 else 'ERROR: ' + se.strip()}")
    else:
        parts.append("(no UUID literals in the failing file)")
    return "\n\n".join(parts) + "\n"

# --------------------------------------------------------------------------

def iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()

def main():
    global PSQL_BASE
    ap = argparse.ArgumentParser(description="pgTAP runner with F-29 first-failure diagnostics capture")
    ap.add_argument("--tests-dir", default=os.path.join(repo_root(), "supabase", "tests"))
    ap.add_argument("--only", action="append", default=[],
                    help="file basename or path to run (repeatable); default: full recursive collection")
    ap.add_argument("--evidence-dir", default=os.path.join(repo_root(), "f29-evidence"))
    ap.add_argument("--continue-on-failure", action="store_true",
                    help="keep running after a failure (a bundle is captured per failing file)")
    ap.add_argument("--diagnose-rerun", action="store_true",
                    help="after capturing a bundle, re-run the failing file once in isolation "
                         "and attach the result to the bundle, LABELED diagnostic-only; "
                         "the recorded suite result and exit code remain the failure")
    ap.add_argument("--allow-skips", action="store_true",
                    help="do not treat pgTAP skips as failures (default: a skip fails the file; "
                         "the mandatory gate requires zero skipped)")
    ap.add_argument("--label", default="")
    args = ap.parse_args()

    env = build_env()
    PSQL_BASE = env.get("PSQL_BIN", "psql")

    # fail closed on environment problems -- a gate that cannot connect
    # proves nothing (probes-runner convention: exit 2, no skip path).
    try:
        rc, so, se = psql("SELECT 1", env, timeout=30)
    except Exception as e:
        print(f"ENVIRONMENT ERROR: cannot invoke psql: {e}", file=sys.stderr); return 2
    if rc != 0:
        print(f"ENVIRONMENT ERROR: cannot connect ({se.strip()})", file=sys.stderr); return 2

    if args.only:
        files = []
        for o in args.only:
            if os.path.isfile(o):
                files.append(os.path.abspath(o))
            else:
                hits = glob.glob(os.path.join(args.tests_dir, "**", o), recursive=True)
                if not hits:
                    print(f"ENVIRONMENT ERROR: --only {o} matched nothing under {args.tests_dir}",
                          file=sys.stderr); return 2
                files += sorted(hits)
    else:
        files = sorted(glob.glob(os.path.join(args.tests_dir, "**", "*.test.sql"), recursive=True))
    if not files:
        print("ENVIRONMENT ERROR: empty collection", file=sys.stderr); return 2

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    run_dir = os.path.join(args.evidence_dir, f"{stamp}-{os.getpid()}")
    os.makedirs(os.path.join(run_dir, "files"), exist_ok=True)

    run_log = {"label": args.label, "started_at": iso(time.time()), "tests_dir": args.tests_dir,
               "collection": [os.path.relpath(f, args.tests_dir) for f in files],
               "order": [], "bundles": []}
    failures = 0

    for idx, path in enumerate(files, 1):
        name = os.path.basename(path)
        before_txt, queues = snapshot(env)
        with open(os.path.join(run_dir, "files", name + ".state-before.txt"), "w") as fh:
            fh.write(before_txt)
        t0 = time.time()
        p = psql_file(path, env)
        t1 = time.time()
        after_txt, _ = snapshot(env, queues)
        with open(os.path.join(run_dir, "files", name + ".state-after.txt"), "w") as fh:
            fh.write(after_txt)
        with open(os.path.join(run_dir, "files", name + ".tap"), "w") as fh:
            fh.write(p.stdout)
        with open(os.path.join(run_dir, "files", name + ".stderr"), "w") as fh:
            fh.write(p.stderr)

        tap = parse_tap(p.stdout)
        err_lines = [l for l in p.stderr.splitlines() if "ERROR" in l or "FATAL" in l]
        passed = (tap["plan"] is not None and tap["plan"] == tap["executed"]
                  and not tap["notok"] and not err_lines and p.returncode == 0
                  and (args.allow_skips or tap["skips"] == 0))
        entry = {"n": idx, "file": name, "path": os.path.relpath(path, args.tests_dir),
                 "started_at": iso(t0), "ended_at": iso(t1),
                 "duration_ms": round((t1 - t0) * 1000),
                 "plan": tap["plan"], "ok": tap["ok"], "notok": len(tap["notok"]),
                 "skips": tap["skips"], "psql_exit": p.returncode,
                 "verdict": "PASS" if passed else "FAIL"}
        run_log["order"].append(entry)
        print(f"[{idx}/{len(files)}] {entry['verdict']}  {name}  "
              f"plan={tap['plan']} ok={tap['ok']} notok={len(tap['notok'])} "
              f"skips={tap['skips']} {entry['duration_ms']}ms", flush=True)

        if passed:
            continue
        failures += 1

        # ---- diagnostics bundle (automatic, on this failure) ----
        bdir = os.path.join(run_dir, f"failure-{idx:03d}-{name}")
        os.makedirs(bdir, exist_ok=True)
        with open(os.path.join(bdir, "tap-output.txt"), "w") as fh:
            fh.write(p.stdout)
        with open(os.path.join(bdir, "tap-stderr.txt"), "w") as fh:
            fh.write(p.stderr)
        fa = [f"file: {name}", f"plan: {tap['plan']}  executed: {tap['executed']}  "
              f"ok: {tap['ok']}  not ok: {len(tap['notok'])}  skips: {tap['skips']}",
              f"psql exit: {p.returncode}", ""]
        if err_lines:
            fa.append("stderr errors:"); fa += err_lines; fa.append("")
        for nk in tap["notok"]:
            fa.append(nk["line"])
            fa += nk["diag"]
            fa.append("")
        if not tap["notok"] and not err_lines:
            fa.append("(failure is a plan/skip/exit-code mismatch; see tap-output.txt in full)")
        with open(os.path.join(bdir, "failing-assertions.txt"), "w") as fh:
            fh.write("\n".join(fa) + "\n")
        with open(os.path.join(bdir, "db-state-before.txt"), "w") as fh:
            fh.write(before_txt)
        with open(os.path.join(bdir, "db-state-after.txt"), "w") as fh:
            fh.write(after_txt)
        ids_txt, uuids = fixture_identifiers(path)
        with open(os.path.join(bdir, "fixture-identifiers.txt"), "w") as fh:
            fh.write(ids_txt)
        with open(os.path.join(bdir, "fixture-state.txt"), "w") as fh:
            fh.write(fixture_state(env, uuids))
        with open(os.path.join(bdir, "environment.txt"), "w") as fh:
            fh.write(environment_text(env))
        with open(os.path.join(bdir, "timing.txt"), "w") as fh:
            fh.write(f"file: {name}\nstarted_at: {entry['started_at']}\nended_at: {entry['ended_at']}\n"
                     f"duration_ms: {entry['duration_ms']}\n"
                     f"(DB-side clocks are in db-state-before.txt / db-state-after.txt, server section)\n")
        with open(os.path.join(bdir, "execution-order.json"), "w") as fh:
            json.dump(run_log["order"], fh, indent=2)
        run_log["bundles"].append(os.path.relpath(bdir, run_dir))
        print(f"  diagnostics bundle: {bdir}", flush=True)

        if args.diagnose_rerun:
            ddir = os.path.join(bdir, "diagnose-rerun")
            os.makedirs(ddir, exist_ok=True)
            t2 = time.time()
            p2 = psql_file(path, env)
            t3 = time.time()
            tap2 = parse_tap(p2.stdout)
            with open(os.path.join(ddir, "tap-output.txt"), "w") as fh:
                fh.write(p2.stdout)
            with open(os.path.join(ddir, "tap-stderr.txt"), "w") as fh:
                fh.write(p2.stderr)
            with open(os.path.join(ddir, "README.txt"), "w") as fh:
                fh.write("DIAGNOSTIC ONLY. This isolated re-run was captured for comparison "
                         "after the failure recorded in the parent bundle. It is NOT the "
                         "suite result: the recorded result remains the failure above, "
                         "per the F-29 gate rule (a successful retry does not satisfy "
                         "acceptance).\n"
                         f"re-run verdict: plan={tap2['plan']} ok={tap2['ok']} "
                         f"notok={len(tap2['notok'])} skips={tap2['skips']} "
                         f"psql_exit={p2.returncode} duration_ms={round((t3 - t2) * 1000)}\n")
            print(f"  diagnose-rerun attached (diagnostic only): plan={tap2['plan']} "
                  f"ok={tap2['ok']} notok={len(tap2['notok'])}", flush=True)

        if not args.continue_on_failure:
            break

    run_log["ended_at"] = iso(time.time())
    run_log["failures"] = failures
    run_log["result"] = "FAIL" if failures else "PASS"
    with open(os.path.join(run_dir, "run-log.json"), "w") as fh:
        json.dump(run_log, fh, indent=2)
    with open(os.path.join(run_dir, "summary.txt"), "w") as fh:
        fh.write(f"result: {run_log['result']}\nfiles run: {len(run_log['order'])} of "
                 f"{len(files)} collected\nfailures: {failures}\n"
                 + "".join(f"bundle: {b}\n" for b in run_log["bundles"]))
    print(f"result: {run_log['result']}  ({len(run_log['order'])}/{len(files)} files, "
          f"{failures} failing)  run dir: {run_dir}")
    return 1 if failures else 0

if __name__ == "__main__":
    sys.exit(main())
