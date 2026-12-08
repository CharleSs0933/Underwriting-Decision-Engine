import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { runMigrations } from '../../infrastructure/database/migration-runner';

jest.setTimeout(15000);

let databaseUrl: string;
let client: Client;

async function connect(): Promise<Client> {
  const connection = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    query_timeout: 10000,
  });
  try {
    await connection.connect();
    return connection;
  } catch (error) {
    await connection.end();
    throw error;
  }
}

async function user(connection: Client): Promise<string> {
  const id = randomUUID();
  await connection.query(
    `INSERT INTO public.users (id, email, password_hash, role)
     VALUES ($1, $2, 'synthetic-test-hash', 'UNDERWRITER')`,
    [id, `${id}@example.test`],
  );
  return id;
}

async function policy(connection: Client, actor: string, product: string, version = 1) {
  const id = randomUUID();
  const criterion = randomUUID();
  const rule = randomUUID();
  await connection.query(
    `INSERT INTO public.rule_sets (id, product_code, currency, version, created_by)
     VALUES ($1, $2, 'USD', $3, $4)`,
    [id, product, version, actor],
  );
  await connection.query(
    `INSERT INTO public.eligibility_criteria (id, rule_set_id, code, value, description)
     VALUES ($1, $2, 'minimum_age', 18, 'Age in whole years')`,
    [criterion, id],
  );
  await connection.query(
    `INSERT INTO public.underwriting_rules
       (id, rule_set_id, code, description, field, operator, failure_decision, eligibility_criterion_id)
     VALUES ($1, $2, 'minimum_age', 'Illustrative age check', 'age_years', 'GTE', 'REJECTED', $3)`,
    [rule, id, criterion],
  );
  return { id, criterion, rule };
}

async function activate(connection: Client, id: string) {
  await connection.query(
    "UPDATE public.rule_sets SET status = 'ACTIVE', published_at = clock_timestamp() WHERE id = $1",
    [id],
  );
}

async function withConnections(work: (first: Client, second: Client) => Promise<void>) {
  const connections: Client[] = [];
  let cleanup: PromiseSettledResult<void>[];
  try {
    const first = await connect();
    connections.push(first);
    const second = await connect();
    connections.push(second);
    await work(first, second);
  } finally {
    cleanup = await Promise.allSettled(
      connections.map(async (connection) => {
        try {
          await connection.query('ROLLBACK');
        } finally {
          await connection.end();
        }
      }),
    );
  }
  if (cleanup.some(({ status }) => status === 'rejected'))
    throw new Error('Test connection cleanup failed');
}

async function removeDraft(set: Awaited<ReturnType<typeof policy>>, actor: string) {
  await client.query('BEGIN');
  try {
    await client.query('DELETE FROM public.underwriting_rules WHERE rule_set_id = $1', [set.id]);
    await client.query('DELETE FROM public.eligibility_criteria WHERE rule_set_id = $1', [set.id]);
    await client.query('DELETE FROM public.rule_sets WHERE id = $1', [set.id]);
    await client.query('DELETE FROM public.users WHERE id = $1', [actor]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function withDraft(
  work: (set: Awaited<ReturnType<typeof policy>>, product: string) => Promise<void>,
) {
  await client.query('BEGIN');
  let actor: string;
  let set: Awaited<ReturnType<typeof policy>>;
  const product = `draft-${randomUUID()}`;
  try {
    actor = await user(client);
    set = await policy(client, actor, product);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  try {
    await work(set, product);
  } finally {
    await removeDraft(set, actor);
  }
}

async function blockedBy(observer: Client, waiter: number, blocker: number): Promise<void> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const result = await observer.query<{ blocked: boolean }>(
      'SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked',
      [waiter, blocker],
    );
    if (result.rows[0]?.blocked) return;
    await delay(20);
  }
  throw new Error('Expected database lock was not observed');
}

beforeAll(async () => {
  const configured = process.env.TEST_DATABASE_URL;
  if (!configured || !new URL(configured).pathname.endsWith('_test')) {
    throw new Error('Set TEST_DATABASE_URL to an isolated PostgreSQL database ending in _test.');
  }
  databaseUrl = configured;
  client = await connect();
  const actual = await client.query<{ name: string }>('SELECT current_database() AS name');
  if (!actual.rows[0]?.name.endsWith('_test')) throw new Error('Refusing a non-test database.');
  await runMigrations(client, resolve('migrations'), 'up');
});

afterAll(async () => {
  await client?.end();
});

it('installs the ten business tables and records one unchanged migration on rerun', async () => {
  const tables = await client.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY tablename",
  );
  expect(tables.rows.map(({ tablename }) => tablename)).toEqual([
    'applications',
    'audit_logs',
    'eligibility_criteria',
    'evaluation_results',
    'idempotency_records',
    'manual_reviews',
    'rule_evaluation_results',
    'rule_sets',
    'underwriting_rules',
    'users',
  ]);
  const before = await client.query('SELECT * FROM public.schema_migrations ORDER BY version');
  expect(await runMigrations(client, resolve('migrations'), 'up')).toEqual([
    { version: 1, filename: '0001_initial_schema.sql', applied: true },
  ]);
  expect(
    (await client.query('SELECT * FROM public.schema_migrations ORDER BY version')).rows,
  ).toEqual(before.rows);
});

describe('schema integrity', () => {
  let actor: string;
  let product: string;
  let set: Awaited<ReturnType<typeof policy>>;
  let application: string;

  beforeEach(async () => {
    await client.query('BEGIN');
    actor = await user(client);
    product = `test-${randomUUID()}`;
    set = await policy(client, actor, product);
    application = randomUUID();
    await client.query(
      `INSERT INTO public.applications
       (id, submitted_by, product_code, currency, applicant_name, date_of_birth,
        employment_status, monthly_income, monthly_debt_payments, requested_amount, term_months, credit_score)
       VALUES ($1, $2, $3, 'USD', 'Synthetic Applicant', '1990-01-01', 'EMPLOYED', 5000, 500, 10000, 24, 700)`,
      [application, actor, product],
    );
  });

  afterEach(async () => {
    await client.query('ROLLBACK');
  });

  async function reject(sql: string, values: unknown[] = [], code = '23514') {
    await client.query('SAVEPOINT rejected_write');
    await expect(client.query(sql, values)).rejects.toMatchObject({ code });
    await client.query('ROLLBACK TO SAVEPOINT rejected_write');
    await client.query('RELEASE SAVEPOINT rejected_write');
  }

  async function evaluate(decision = 'MANUAL_REVIEW', policyId = set.id) {
    const id = randomUUID();
    await client.query(
      `INSERT INTO public.evaluation_results
       (id, application_id, rule_set_id, initiated_by, decision, engine_version, derived_metrics)
       VALUES ($1, $2, $3, $4, $5, 'schema-test-v1', '{"age_years":36,"debt_to_income_ratio":"0.1"}')`,
      [id, application, policyId, actor, decision],
    );
    return id;
  }

  it('preserves decimal precision, UUID defaults and timestamp column types', async () => {
    const stored = await client.query<{ id: string; income: string; amount: string }>(
      `INSERT INTO public.applications
       (submitted_by, product_code, currency, applicant_name, date_of_birth, employment_status,
        monthly_income, monthly_debt_payments, requested_amount, term_months, credit_score)
       VALUES ($1, $2, 'USD', 'Synthetic', '1990-01-01', 'OTHER', '9999999999999999.99', 0, '0.01', 1, 0)
       RETURNING id, monthly_income AS income, requested_amount AS amount`,
      [actor, product],
    );
    expect(stored.rows[0]).toEqual({
      id: expect.any(String),
      income: '9999999999999999.99',
      amount: '0.01',
    });
    expect(stored.rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    const timestamps = await client.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public'
       AND column_name IN ('created_at', 'updated_at', 'submitted_at', 'evaluated_at', 'published_at', 'archived_at', 'resolved_at', 'expires_at')`,
    );
    expect(timestamps.rows.length).toBeGreaterThan(15);
    expect(timestamps.rows.every(({ data_type }) => data_type === 'timestamp with time zone')).toBe(
      true,
    );
  });

  it('rejects duplicate case-insensitive logins, nulls and orphan references', async () => {
    await reject(
      "INSERT INTO public.users (email, password_hash, role) VALUES ($1, 'hash', 'ADMIN')",
      [`${actor}@EXAMPLE.TEST`],
      '23505',
    );
    await reject(
      "INSERT INTO public.users (email, password_hash, role) VALUES ('null@example.test', NULL, 'ADMIN')",
      [],
      '23502',
    );
    await reject(
      "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'USD', 1, $2)",
      [`test-${randomUUID()}`, randomUUID()],
      '23503',
    );
  });

  it('rejects invalid monetary values, currency, dates and role values', async () => {
    for (const amount of ['-1', 'NaN']) {
      await reject('UPDATE public.eligibility_criteria SET value = $1 WHERE id = $2', [
        amount,
        set.criterion,
      ]);
    }
    await reject(
      "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'usd', 1, $2)",
      [`test-${randomUUID()}`, actor],
    );
    await reject(
      "INSERT INTO public.users (email, password_hash, role) VALUES ('invalid@example.test', 'hash', 'ROOT')",
    );
    await reject("UPDATE public.rule_sets SET updated_at = '-infinity' WHERE id = $1", [set.id]);
    for (const [income, birthDate] of [
      ['-1', '1990-01-01'],
      ['NaN', '1990-01-01'],
      ['1000', '2100-01-01'],
    ]) {
      await reject(
        `INSERT INTO public.applications
        (submitted_by, product_code, currency, applicant_name, date_of_birth, employment_status,
         monthly_income, monthly_debt_payments, requested_amount, term_months, credit_score)
        VALUES ($1, $2, 'USD', 'Synthetic', $3, 'OTHER', $4, 0, 100, 12, 700)`,
        [actor, product, birthDate, income],
      );
    }
  });

  it('rejects whitespace-only required text including tabs and newlines', async () => {
    await reject('UPDATE public.underwriting_rules SET description = $1 WHERE id = $2', [
      '\t\n',
      set.rule,
    ]);
    await reject(
      "INSERT INTO public.users (email, password_hash, role) VALUES ($1, 'hash', 'ADMIN')",
      ['\t\n'],
    );
  });

  it('rejects duplicate product versions and multiple active policies', async () => {
    await reject(
      "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'USD', 1, $2)",
      [product, actor],
      '23505',
    );
    const next = await policy(client, actor, product, 2);
    await activate(client, set.id);
    await reject(
      "UPDATE public.rule_sets SET status = 'ACTIVE', published_at = clock_timestamp() WHERE id = $1",
      [next.id],
      '23505',
    );
  });

  it('rejects conflicting product currencies and changes to policy identity', async () => {
    await reject(
      "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'EUR', 2, $2)",
      [product, actor],
    );
    await reject('UPDATE public.rule_sets SET product_code = $1 WHERE id = $2', [
      `test-${randomUUID()}`,
      set.id,
    ]);
  });

  it('enforces operand exclusivity and criterion membership in the same rule set', async () => {
    await reject(
      "UPDATE public.underwriting_rules SET expected_value = '18'::jsonb WHERE id = $1",
      [set.rule],
    );
    await reject(
      'UPDATE public.underwriting_rules SET eligibility_criterion_id = NULL WHERE id = $1',
      [set.rule],
    );
    const other = await policy(client, actor, product, 2);
    await reject(
      'UPDATE public.underwriting_rules SET eligibility_criterion_id = $1 WHERE id = $2',
      [other.criterion, set.rule],
      '23503',
    );
    await reject(
      "UPDATE public.underwriting_rules SET eligibility_criterion_id = NULL, expected_value = 'null'::jsonb WHERE id = $1",
      [set.rule],
    );
  });

  it('allows draft changes and deletion but freezes published parent and child content', async () => {
    await client.query(
      "UPDATE public.underwriting_rules SET description = 'Updated draft' WHERE id = $1",
      [set.rule],
    );
    await activate(client, set.id);
    await reject('UPDATE public.rule_sets SET version = 3 WHERE id = $1', [set.id]);
    await reject(
      "UPDATE public.underwriting_rules SET description = 'Changed after publication' WHERE id = $1",
      [set.rule],
    );
    await reject('DELETE FROM public.eligibility_criteria WHERE id = $1', [set.criterion]);
    await reject(
      "INSERT INTO public.eligibility_criteria (rule_set_id, code, value, description) VALUES ($1, 'extra', 1, 'Extra')",
      [set.id],
    );
    await reject('DELETE FROM public.rule_sets WHERE id = $1', [set.id]);
    const draft = await policy(client, actor, product, 2);
    await client.query('DELETE FROM public.underwriting_rules WHERE id = $1', [draft.rule]);
    await client.query('DELETE FROM public.eligibility_criteria WHERE id = $1', [draft.criterion]);
    await client.query('DELETE FROM public.rule_sets WHERE id = $1', [draft.id]);
  });

  it('rejects direct published insertion and policy reactivation after archival', async () => {
    await reject(
      "INSERT INTO public.rule_sets (product_code, currency, version, created_by, status, published_at) VALUES ($1, 'USD', 2, $2, 'ACTIVE', clock_timestamp())",
      [product, actor],
    );
    await activate(client, set.id);
    await client.query(
      "UPDATE public.rule_sets SET status = 'ARCHIVED', archived_at = clock_timestamp() WHERE id = $1",
      [set.id],
    );
    await reject(
      "UPDATE public.rule_sets SET status = 'ACTIVE', archived_at = NULL WHERE id = $1",
      [set.id],
    );
  });

  it('rejects draft, mismatched and backdated evaluations', async () => {
    await reject(
      `INSERT INTO public.evaluation_results (application_id, rule_set_id, initiated_by, decision, engine_version, derived_metrics)
       VALUES ($1, $2, $3, 'APPROVED', 'v1', '{}')`,
      [application, set.id, actor],
    );
    const other = await policy(client, actor, `other-${randomUUID()}`);
    await activate(client, other.id);
    await reject(
      `INSERT INTO public.evaluation_results (application_id, rule_set_id, initiated_by, decision, engine_version, derived_metrics)
      VALUES ($1, $2, $3, 'APPROVED', 'v1', '{}')`,
      [application, other.id, actor],
    );
    await activate(client, set.id);
    await reject(
      `INSERT INTO public.evaluation_results (application_id, rule_set_id, initiated_by, decision, engine_version, derived_metrics, evaluated_at)
      VALUES ($1, $2, $3, 'APPROVED', 'v1', '{}', '2000-01-01')`,
      [application, set.id, actor],
    );
  });

  it('enforces per-rule uniqueness, outcomes and policy consistency', async () => {
    const other = await policy(client, actor, product, 2);
    await activate(client, set.id);
    const evaluation = await evaluate();
    const insert = `INSERT INTO public.rule_evaluation_results
      (evaluation_id, rule_id, rule_set_id, observed_value, passed, outcome, reason_code, reason)
      VALUES ($1, $2, $3, '36', $4, $5, 'AGE_CHECK', 'Synthetic age check')`;
    await reject(insert, [evaluation, other.rule, set.id, true, 'PASS'], '23503');
    await reject(insert, [evaluation, other.rule, other.id, true, 'PASS'], '23503');
    await reject(insert, [evaluation, set.rule, set.id, false, 'PASS']);
    await client.query(insert, [evaluation, set.rule, set.id, true, 'PASS']);
    await reject(insert, [evaluation, set.rule, set.id, true, 'PASS'], '23505');
  });

  it('protects application, evaluation, per-rule and audit history from updates and deletion', async () => {
    await activate(client, set.id);
    const evaluation = await evaluate();
    const result = randomUUID();
    const audit = randomUUID();
    await client.query(
      `INSERT INTO public.rule_evaluation_results
      (id, evaluation_id, rule_id, rule_set_id, observed_value, passed, outcome, reason_code, reason)
      VALUES ($1, $2, $3, $4, '36', true, 'PASS', 'AGE', 'Synthetic')`,
      [result, evaluation, set.rule, set.id],
    );
    await client.query(
      "INSERT INTO public.audit_logs (id, actor_id, action, target_type, target_id) VALUES ($1, $2, 'EVALUATED', 'EVALUATION', $3)",
      [audit, actor, evaluation],
    );
    await reject('UPDATE public.applications SET requested_amount = 1 WHERE id = $1', [
      application,
    ]);
    await reject('DELETE FROM public.applications WHERE id = $1', [application]);
    await reject("UPDATE public.evaluation_results SET decision = 'APPROVED' WHERE id = $1", [
      evaluation,
    ]);
    await reject('DELETE FROM public.evaluation_results WHERE id = $1', [evaluation]);
    await reject("UPDATE public.rule_evaluation_results SET reason = 'changed' WHERE id = $1", [
      result,
    ]);
    await reject('DELETE FROM public.rule_evaluation_results WHERE id = $1', [result]);
    await reject("UPDATE public.audit_logs SET action = 'changed' WHERE id = $1", [audit]);
    await reject('DELETE FROM public.audit_logs WHERE id = $1', [audit]);
    await reject('TRUNCATE public.audit_logs');
    expect(
      (await client.query('SELECT id FROM public.audit_logs WHERE id = $1', [audit])).rowCount,
    ).toBe(1);
    await reject('DELETE FROM public.users WHERE id = $1', [actor], '23503');
  });

  it('resolves one review once while retaining the original automated decision', async () => {
    await activate(client, set.id);
    const evaluation = await evaluate();
    const review = randomUUID();
    await client.query('INSERT INTO public.manual_reviews (id, evaluation_id) VALUES ($1, $2)', [
      review,
      evaluation,
    ]);
    await reject(
      'INSERT INTO public.manual_reviews (evaluation_id) VALUES ($1)',
      [evaluation],
      '23505',
    );
    await reject("UPDATE public.manual_reviews SET status = 'RESOLVED' WHERE id = $1", [review]);
    await reject(
      `UPDATE public.manual_reviews SET status = 'RESOLVED', reviewer_id = $2,
      resolution = 'APPROVED', reason = 'Synthetic resolution', resolved_at = '2000-01-01' WHERE id = $1`,
      [review, actor],
    );
    await client.query(
      `UPDATE public.manual_reviews SET status = 'RESOLVED', reviewer_id = $2,
      resolution = 'APPROVED', reason = 'Synthetic resolution', resolved_at = clock_timestamp() WHERE id = $1`,
      [review, actor],
    );
    await reject("UPDATE public.manual_reviews SET resolution = 'REJECTED' WHERE id = $1", [
      review,
    ]);
    await reject('DELETE FROM public.manual_reviews WHERE id = $1', [review]);
    expect(
      (
        await client.query('SELECT decision FROM public.evaluation_results WHERE id = $1', [
          evaluation,
        ])
      ).rows[0]?.decision,
    ).toBe('MANUAL_REVIEW');
    const approved = await evaluate('APPROVED');
    await reject('INSERT INTO public.manual_reviews (evaluation_id) VALUES ($1)', [approved]);
  });

  it('enforces idempotency ownership, uniqueness, fingerprint and expiry', async () => {
    await activate(client, set.id);
    const evaluation = await evaluate();
    const otherActor = await user(client);
    const insert = `INSERT INTO public.idempotency_records
      (principal_id, scope, key, request_fingerprint, evaluation_id, expires_at)
      VALUES ($1, 'evaluate', 'synthetic-key', $2, $3, $4)`;
    const fingerprint = 'a'.repeat(64);
    await reject(insert, [otherActor, fingerprint, evaluation, '2100-01-01'], '23503');
    await reject(insert, [actor, 'invalid', evaluation, '2100-01-01']);
    await reject(insert, [actor, fingerprint, evaluation, '2000-01-01']);
    await client.query(insert, [actor, fingerprint, evaluation, '2100-01-01']);
    await reject(insert, [actor, fingerprint, evaluation, '2100-01-01'], '23505');
  });
});

describe('policy write concurrency', () => {
  it('serializes competing currencies before validating the product invariant', async () => {
    const actor = await user(client);
    const product = `currency-${randomUUID()}`;
    const id = randomUUID();
    try {
      await withConnections(async (first, second) => {
        await first.query('BEGIN');
        await second.query('BEGIN');
        await first.query(
          "INSERT INTO public.rule_sets (id, product_code, currency, version, created_by) VALUES ($1, $2, 'USD', 1, $3)",
          [id, product, actor],
        );
        const firstPid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0]
          .pid as number;
        const secondPid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0]
          .pid as number;
        const pending = second
          .query(
            "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'EUR', 2, $2)",
            [product, actor],
          )
          .then(
            () => null,
            (error: unknown) => error,
          );
        await blockedBy(client, secondPid, firstPid);
        await first.query('COMMIT');
        expect(await pending).toMatchObject({ code: '23514' });
      });
    } finally {
      await client.query('DELETE FROM public.rule_sets WHERE id = $1', [id]);
      await client.query('DELETE FROM public.users WHERE id = $1', [actor]);
    }
  });

  it('makes publication wait for an in-flight child edit and protects children afterward', async () => {
    await withDraft(async (set) =>
      withConnections(async (first, second) => {
        await first.query('BEGIN');
        await second.query('BEGIN');
        await first.query(
          "UPDATE public.underwriting_rules SET description = 'In-flight edit' WHERE id = $1",
          [set.rule],
        );
        const firstPid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0]
          .pid as number;
        const secondPid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0]
          .pid as number;
        const pending = activate(second, set.id).then(
          () => null,
          (error: unknown) => error,
        );
        await blockedBy(client, secondPid, firstPid);
        await first.query('ROLLBACK');
        expect(await pending).toBeNull();
        await expect(
          second.query('DELETE FROM public.underwriting_rules WHERE id = $1', [set.rule]),
        ).rejects.toMatchObject({ code: '23514' });
      }),
    );
  });

  it('fails promptly instead of waiting on a product lock while holding a policy row', async () => {
    await withDraft(async (set, product) =>
      withConnections(async (first, second) => {
        await first.query('BEGIN');
        await second.query('BEGIN');
        await first.query('SELECT public.lock_policy_product($1)', [product]);
        await expect(
          second.query('UPDATE public.rule_sets SET updated_at = clock_timestamp() WHERE id = $1', [
            set.id,
          ]),
        ).rejects.toMatchObject({ code: '55P03' });
        await second.query('ROLLBACK');
        await activate(first, set.id);
      }),
    );
  });

  it('fails promptly instead of holding a child row while waiting for its parent', async () => {
    await withDraft(async (set) =>
      withConnections(async (first, second) => {
        await first.query('BEGIN');
        await second.query('BEGIN');
        await first.query('SELECT id FROM public.rule_sets WHERE id = $1 FOR UPDATE', [set.id]);
        await expect(
          second.query(
            "UPDATE public.underwriting_rules SET description = 'Competing edit' WHERE id = $1",
            [set.rule],
          ),
        ).rejects.toMatchObject({ code: '55P03' });
        await second.query('ROLLBACK');
        await first.query(
          "UPDATE public.underwriting_rules SET description = 'Owner edit' WHERE id = $1",
          [set.rule],
        );
      }),
    );
  });

  it('rejects policy writes under repeatable-read snapshots', async () => {
    const connection = await connect();
    try {
      await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const actor = await user(connection);
      await expect(
        connection.query(
          "INSERT INTO public.rule_sets (product_code, currency, version, created_by) VALUES ($1, 'USD', 1, $2)",
          [`isolation-${randomUUID()}`, actor],
        ),
      ).rejects.toMatchObject({ code: '25001' });
    } finally {
      await connection.query('ROLLBACK');
      await connection.end();
    }
  });
});
