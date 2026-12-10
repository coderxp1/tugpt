/**
 * In-memory Supabase + broker fakes for the connect-server test suites.
 *
 * The fake query builder implements exactly the chain shapes the package
 * uses (insert/select/update with eq/is filters, order/limit, single /
 * maybeSingle terminals, and rpc) against plain row arrays, so tests can
 * assert both the returned values and the side effects (rows written,
 * filters applied, updates recorded). It is deliberately NOT a general
 * PostgREST emulation: an unsupported chain shape fails loudly instead of
 * silently returning something plausible.
 *
 * Each query chain must be awaited exactly once; terminals and the
 * thenable both execute the recorded operation.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  BrokerClient,
  BrokerResult,
  ConnectionScope,
  TokenSet,
} from '@tugpt/credential-broker';

export type Row = Record<string, unknown>;

export interface Filter {
  readonly column: string;
  readonly op: 'eq' | 'is';
  readonly value: unknown;
}

export interface RecordedCall {
  readonly table: string;
  readonly op: 'select' | 'insert' | 'update';
  readonly payload?: Row;
  readonly filters: readonly Filter[];
}

type RpcOutcome = { data?: unknown; error?: unknown };
type RpcHandler = (args: Record<string, unknown>) => RpcOutcome;

export class FakeSupabase {
  private readonly tables = new Map<string, Row[]>();
  private readonly rpcHandlers = new Map<string, RpcHandler>();
  private readonly injectedErrors = new Map<string, unknown>();
  readonly calls: RecordedCall[] = [];
  readonly rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  private seq = 0;

  rows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  seed(table: string, rows: readonly Row[]): void {
    for (const row of rows) this.rows(table).push({ ...row });
  }

  /** Make the next (and every) `${op}` on `table` return this error. */
  injectError(table: string, op: 'select' | 'insert' | 'update', error: unknown): void {
    this.injectedErrors.set(`${table}:${op}`, error);
  }

  clearError(table: string, op: 'select' | 'insert' | 'update'): void {
    this.injectedErrors.delete(`${table}:${op}`);
  }

  errorFor(table: string, op: 'select' | 'insert' | 'update'): unknown {
    return this.injectedErrors.get(`${table}:${op}`) ?? null;
  }

  stubRpc(fn: string, handler: RpcOutcome | RpcHandler): void {
    this.rpcHandlers.set(fn, typeof handler === 'function' ? handler : () => handler);
  }

  from(table: string): FakeQuery {
    return new FakeQuery(this, table);
  }

  rpc(fn: string, args: Record<string, unknown>): Promise<RpcOutcome & { data: unknown; error: unknown }> {
    this.rpcCalls.push({ fn, args });
    const handler = this.rpcHandlers.get(fn);
    if (!handler) {
      return Promise.resolve({ data: null, error: { message: `no rpc stub registered for ${fn}` } });
    }
    const outcome = handler(args);
    return Promise.resolve({ data: outcome.data ?? null, error: outcome.error ?? null });
  }

  nextId(): string {
    this.seq += 1;
    return `fake-${this.seq}`;
  }

  asClient(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }
}

class FakeQuery {
  private op: 'select' | 'insert' | 'update' = 'select';
  private payload: Row | null = null;
  private readonly filters: Filter[] = [];
  private orderBy: { column: string; ascending: boolean } | null = null;
  private limitN: number | null = null;
  /** PostgREST `.select()` after a write asks for the affected rows back. */
  private returning = false;

  constructor(
    private readonly db: FakeSupabase,
    private readonly table: string,
  ) {}

  insert(payload: Row): this {
    this.op = 'insert';
    this.payload = { ...payload };
    return this;
  }

  update(payload: Row): this {
    this.op = 'update';
    this.payload = { ...payload };
    return this;
  }

  select(): this {
    this.returning = true;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ column, op: 'eq', value });
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push({ column, op: 'is', value });
    return this;
  }

  order(column: string, opts?: { ascending?: boolean }): this {
    this.orderBy = { column, ascending: opts?.ascending ?? true };
    return this;
  }

  limit(n: number): this {
    this.limitN = n;
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => {
      if (f.op === 'is') return (row[f.column] ?? null) === (f.value ?? null);
      return row[f.column] === f.value;
    });
  }

  private execute(): { data: unknown; error: unknown } {
    this.db.calls.push({
      table: this.table,
      op: this.op,
      payload: this.payload ?? undefined,
      filters: [...this.filters],
    });
    const error = this.db.errorFor(this.table, this.op);
    if (error) return { data: null, error };

    const rows = this.db.rows(this.table);
    if (this.op === 'insert') {
      const row: Row = { ...(this.payload as Row) };
      if (row['id'] === undefined) row['id'] = this.db.nextId();
      if (row['created_at'] === undefined) row['created_at'] = '2026-01-15T12:00:00.000Z';
      rows.push(row);
      return { data: [row], error: null };
    }
    if (this.op === 'update') {
      const matched: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          Object.assign(row, this.payload as Row);
          matched.push({ ...row });
        }
      }
      // Without `.select()` PostgREST reports no rows (data: null) even
      // when the update matched — the distinction the single-use consume
      // check depends on, so the fake keeps it faithfully.
      return { data: this.returning ? matched : null, error: null };
    }
    let matched = rows.filter((r) => this.matches(r));
    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      matched = [...matched].sort((a, b) => {
        const av = String(a[column] ?? '');
        const bv = String(b[column] ?? '');
        return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    if (this.limitN !== null) matched = matched.slice(0, this.limitN);
    return { data: matched.map((r) => ({ ...r })), error: null };
  }

  async single(): Promise<{ data: unknown; error: unknown }> {
    const { data, error } = this.execute();
    if (error) return { data: null, error };
    const arr = data as Row[];
    if (arr.length === 1) return { data: arr[0], error: null };
    return { data: null, error: { message: `expected one row, got ${arr.length}` } };
  }

  async maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    const { data, error } = this.execute();
    if (error) return { data: null, error };
    const arr = data as Row[];
    return { data: arr.length === 1 ? arr[0] : null, error: null };
  }

  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }
}

/** Records broker calls; outcomes are scriptable per test. */
export class FakeBroker {
  readonly storeCalls: Array<{ scope: ConnectionScope; tokenSet: TokenSet }> = [];
  readonly revokeCalls: ConnectionScope[] = [];
  storeResult: BrokerResult<unknown> = { ok: true, value: {} };
  revokeResult: BrokerResult<{ revoked: true }> = { ok: true, value: { revoked: true } };

  async storeOAuthResult(scope: ConnectionScope, tokenSet: TokenSet): Promise<BrokerResult<unknown>> {
    this.storeCalls.push({ scope, tokenSet });
    return this.storeResult;
  }

  async revoke(scope: ConnectionScope): Promise<BrokerResult<{ revoked: true }>> {
    this.revokeCalls.push(scope);
    return this.revokeResult;
  }

  asClient(): BrokerClient {
    return this as unknown as BrokerClient;
  }
}
