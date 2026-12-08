import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Client, type Pool, type PoolClient } from 'pg';
import { createDatabase } from '../../config/database';
import { parseEnv } from '../../config/env';
import { createLogger } from '../../infrastructure/logging/logger';

jest.setTimeout(15000);

let databaseUrl: string;
let observer: Client | undefined;
let pool: Pool | undefined;
let closing: Promise<void> | undefined;
const checkedOut = new Set<PoolClient>();

function createPool(overrides: NodeJS.ProcessEnv = {}): Pool {
  pool = createDatabase(
    parseEnv({
      DATABASE_URL: databaseUrl,
      REDIS_URL: 'redis://127.0.0.1:1',
      DB_POOL_MAX: '2',
      DB_IDLE_TIMEOUT_MS: '10000',
      DB_CONNECT_TIMEOUT_MS: '2000',
      DB_QUERY_TIMEOUT_MS: '2000',
      ...overrides,
    }),
    createLogger('silent'),
  );
  return pool;
}

async function checkout(connectionPool: Pool): Promise<PoolClient> {
  const client = await connectionPool.connect();
  checkedOut.add(client);
  return client;
}

function release(client: PoolClient): void {
  if (checkedOut.delete(client)) client.release();
}

function closePool(): Promise<void> {
  closing ??= pool ? pool.end() : Promise.resolve();
  return closing;
}

function event(connectionPool: Pool, name: 'error' | 'remove') {
  const pending = once(connectionPool, name, { signal: AbortSignal.timeout(3000) });
  // Setup can fail before the original promise is awaited; keep that rejection handled too.
  void pending.catch(() => {});
  return pending;
}

beforeAll(async () => {
  const configured = process.env.TEST_DATABASE_URL;
  if (!configured || !new URL(configured).pathname.endsWith('_test')) {
    throw new Error('Set TEST_DATABASE_URL to an isolated PostgreSQL database ending in _test.');
  }
  databaseUrl = configured;
  observer = new Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3000,
    query_timeout: 3000,
  });
  await observer.connect();
  const actual = await observer.query<{ name: string }>('SELECT current_database() AS name');
  if (!actual.rows[0]?.name.endsWith('_test')) throw new Error('Refusing a non-test database.');
});

afterEach(async () => {
  for (const client of checkedOut) release(client);
  try {
    await closePool();
  } finally {
    pool = undefined;
    closing = undefined;
  }
});

afterAll(async () => {
  await observer?.end();
});

it('caps connections and gives the next waiter a released backend', async () => {
  const connectionPool = createPool();
  const first = await checkout(connectionPool);
  const second = await checkout(connectionPool);
  const firstPid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const secondPid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const pending = checkout(connectionPool);
  const saturated = { total: connectionPool.totalCount, waiting: connectionPool.waitingCount };
  release(first);
  const third = await pending;
  expect(saturated).toEqual({ total: 2, waiting: 1 });
  expect(secondPid).not.toBe(firstPid);
  expect((await third.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(firstPid);
  expect(connectionPool.waitingCount).toBe(0);
});

it('bounds acquisition when exhausted and remains usable after the timeout', async () => {
  const connectionPool = createPool({ DB_POOL_MAX: '1', DB_CONNECT_TIMEOUT_MS: '150' });
  const first = await checkout(connectionPool);
  const waiting = connectionPool.connect().then((client) => client.release());
  await expect(waiting).rejects.toThrow(/timeout/i);
  expect(connectionPool.totalCount).toBe(1);
  expect(connectionPool.waitingCount).toBe(0);
  release(first);
  expect((await connectionPool.query('SELECT 42 AS value')).rows[0]?.value).toBe(42);
});

it('evicts an idle connection and can establish another afterward', async () => {
  const connectionPool = createPool({ DB_POOL_MAX: '1', DB_IDLE_TIMEOUT_MS: '100' });
  const first = await checkout(connectionPool);
  const firstPid = (await first.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const removed = event(connectionPool, 'remove');
  release(first);
  await removed;
  expect(connectionPool.totalCount).toBe(0);
  expect(connectionPool.idleCount).toBe(0);
  expect((await connectionPool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).not.toBe(
    firstPid,
  );
});

it('applies the statement timeout and recovers from a slow query failure', async () => {
  const connectionPool = createPool({ DB_POOL_MAX: '1', DB_QUERY_TIMEOUT_MS: '150' });
  const settings = await connectionPool.query(
    "SELECT current_setting('statement_timeout') AS timeout, current_setting('application_name') AS name",
  );
  expect(settings.rows[0]).toEqual({ timeout: '150ms', name: 'underwriting-decision-engine' });
  // Keep this query's client deadline longer so the server must report statement cancellation.
  const slowQuery = { text: 'SELECT pg_sleep(1)', query_timeout: 2000 };
  await expect(connectionPool.query(slowQuery)).rejects.toMatchObject({ code: '57014' });
  expect((await connectionPool.query('SELECT 42 AS value')).rows[0]?.value).toBe(42);
});

it('handles loss of its own idle backend and replaces it on the next query', async () => {
  const connectionPool = createPool({ DB_POOL_MAX: '1' });
  const marker = `pool-test-${randomUUID()}`;
  const pid = (
    await connectionPool.query(
      "SELECT pg_backend_pid() AS pid, set_config('application_name', $1, false)",
      [marker],
    )
  ).rows[0].pid as number;
  const failure = event(connectionPool, 'error');
  const result = await observer!.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
     WHERE pid = $1 AND application_name = $2 AND datname = current_database()
       AND usename = current_user AND state = 'idle' AND backend_type = 'client backend'`,
    [pid, marker],
  );
  expect(result.rows[0]?.terminated).toBe(true);
  const [error] = await failure;
  expect(error).toMatchObject({ code: '57P01' });
  const replacement = await connectionPool.query('SELECT pg_backend_pid() AS pid, 42 AS value');
  expect(replacement.rows[0]?.pid).not.toBe(pid);
  expect(replacement.rows[0]?.value).toBe(42);
});

it('drains checked-out clients before ending and rejects new work afterward', async () => {
  const connectionPool = createPool({ DB_POOL_MAX: '1' });
  const client = await checkout(connectionPool);
  let ended = false;
  const ending = closePool().then(() => {
    ended = true;
  });
  expect((await client.query('SELECT 42 AS value')).rows[0]?.value).toBe(42);
  expect(ended).toBe(false);
  release(client);
  await ending;
  expect(ended).toBe(true);
  expect(connectionPool.totalCount).toBe(0);
  await expect(connectionPool.query('SELECT 1')).rejects.toThrow(/end/i);
});
