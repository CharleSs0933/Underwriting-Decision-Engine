import { randomUUID } from 'node:crypto';
import { Client, type Pool, type PoolClient } from 'pg';
import { createDatabase } from '../../config/database';
import { parseEnv } from '../../config/env';
import { createLogger } from '../../infrastructure/logging/logger';
import { withTransaction } from '../../infrastructure/database/transaction';

jest.setTimeout(15000);

// This identifier is generated locally, never from request/config input. Values use SQL parameters.
const table = `public."transaction_test_${randomUUID().replaceAll('-', '')}"`;
let observer: Client | undefined;
let pool: Pool | undefined;
let tableCreated = false;
const checkedOut = new Set<PoolClient>();

beforeAll(async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith('_test')) {
    throw new Error('Set TEST_DATABASE_URL to an isolated PostgreSQL database ending in _test.');
  }
  observer = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3000,
    query_timeout: 3000,
  });
  await observer.connect();
  const actual = await observer.query<{ name: string }>('SELECT current_database() AS name');
  if (!actual.rows[0]?.name.endsWith('_test')) throw new Error('Refusing a non-test database.');
  await observer.query(`CREATE TABLE ${table} (
    id UUID PRIMARY KEY,
    value TEXT NOT NULL UNIQUE DEFERRABLE INITIALLY DEFERRED
  )`);
  tableCreated = true;
  pool = createDatabase(
    parseEnv({
      DATABASE_URL: databaseUrl,
      REDIS_URL: 'redis://127.0.0.1:1',
      DB_POOL_MAX: '1',
      DB_CONNECT_TIMEOUT_MS: '3000',
      DB_QUERY_TIMEOUT_MS: '3000',
    }),
    createLogger('silent'),
  );
  pool.on('acquire', (client) => checkedOut.add(client));
  pool.on('release', (_error, client) => checkedOut.delete(client));
});

afterEach(() => {
  try {
    expect(checkedOut.size).toBe(0);
  } finally {
    // A release regression must fail without leaving a checked-out client that hangs pool.end().
    for (const client of checkedOut) client.release(true);
  }
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    try {
      if (tableCreated) await observer!.query(`DROP TABLE ${table}`);
    } finally {
      await observer?.end();
    }
  }
});

async function insert(client: PoolClient, id: string, value = id): Promise<void> {
  await client.query(`INSERT INTO ${table} (id, value) VALUES ($1, $2)`, [id, value]);
}

async function visible(ids: string[]): Promise<number> {
  const result = await observer!.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM ${table} WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return result.rows[0]!.count;
}

it('makes related writes visible together only after commit and returns the callback result', async () => {
  const ids = [randomUUID(), randomUUID()];
  const result = await withTransaction(pool!, async (client) => {
    await insert(client, ids[0]!);
    await insert(client, ids[1]!);
    expect(await visible(ids)).toBe(0);
    return { saved: 2 };
  });
  expect(result).toEqual({ saved: 2 });
  expect(await visible(ids)).toBe(2);
});

it('rolls back callback failures and returns the clean client for reuse', async () => {
  const id = randomUUID();
  const original = new Error('synthetic callback failure');
  const before = (await pool!.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await expect(
    withTransaction(pool!, async (client) => {
      await insert(client, id);
      throw original;
    }),
  ).rejects.toBe(original);
  expect(await visible([id])).toBe(0);
  const after = await pool!.query('SELECT pg_backend_pid() AS pid, 42 AS value');
  expect(after.rows[0]).toEqual({ pid: before, value: 42 });
});

it('rolls back all writes on a SQL error and permits a later transaction', async () => {
  const id = randomUUID();
  await expect(
    withTransaction(pool!, async (client) => {
      await insert(client, id);
      await insert(client, id);
    }),
  ).rejects.toMatchObject({ code: '23505' });
  expect(await visible([id])).toBe(0);
  const later = randomUUID();
  await withTransaction(pool!, async (client) => insert(client, later));
  expect(await visible([later])).toBe(1);
});

it('does not report success if a swallowed SQL error causes COMMIT to roll back', async () => {
  const id = randomUUID();
  await expect(
    withTransaction(pool!, async (client) => {
      await insert(client, id);
      await insert(client, id).catch(() => {});
      return 'must not be returned';
    }),
  ).rejects.toThrow(/commit.*not confirmed/i);
  expect(await visible([id])).toBe(0);
  expect((await pool!.query('SELECT 42 AS value')).rows[0]?.value).toBe(42);
});

it('propagates a real deferred-constraint COMMIT failure without persisting partial writes', async () => {
  const ids = [randomUUID(), randomUUID()];
  const duplicatedValue = randomUUID();
  let callbackCompleted = false;
  await expect(
    withTransaction(pool!, async (client) => {
      await insert(client, ids[0]!, duplicatedValue);
      await insert(client, ids[1]!, duplicatedValue);
      callbackCompleted = true;
      return 'not committed';
    }),
  ).rejects.toMatchObject({ code: '23505' });
  expect(callbackCompleted).toBe(true);
  expect(await visible(ids)).toBe(0);
  expect((await pool!.query('SELECT 42 AS value')).rows[0]?.value).toBe(42);
});
