import { Client, type Pool, type PoolClient, type QueryResult } from 'pg';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { withTransaction } from '../../infrastructure/database/transaction';

function fixture() {
  const client = new Client() as PoolClient;
  const release = jest.fn();
  const query = jest.fn<Promise<QueryResult>, [string]>().mockImplementation(async (sql) => ({
    command: sql,
    rowCount: null,
    oid: 0,
    rows: [],
    fields: [],
  }));
  client.query = query as unknown as PoolClient['query'];
  client.release = release;
  const connect = jest.fn<Promise<PoolClient>, []>().mockResolvedValue(client);
  const poolQuery = jest.fn();
  const pool = { connect, query: poolQuery } as unknown as Pool;
  return { client, release, query, connect, pool, poolQuery };
}

it('commits once on the checked-out client and returns the typed callback result', async () => {
  const { client, release, query, connect, pool, poolQuery } = fixture();
  const value: number = await withTransaction(pool, async (connection) => {
    expect(connection).toBe(client);
    await connection.query('SELECT 1');
    return 42;
  });
  expect(value).toBe(42);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
  expect(poolQuery).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(false);
  expect(client.listenerCount('error')).toBe(0);
});

it('does not run work or attempt cleanup when acquiring a client fails', async () => {
  const { pool, connect, query, release } = fixture();
  const error = new Error('acquisition failed');
  connect.mockRejectedValueOnce(error);
  const work = jest.fn();
  await expect(withTransaction(pool, work)).rejects.toBe(error);
  expect(work).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it('discards a client when BEGIN fails without running the callback', async () => {
  const { pool, client, query, release } = fixture();
  const error = new Error('begin failed');
  query.mockRejectedValueOnce(error);
  const work = jest.fn();
  await expect(withTransaction(pool, work)).rejects.toBe(error);
  expect(work).not.toHaveBeenCalled();
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN']);
  expect(release).toHaveBeenCalledWith(true);
  expect(client.listenerCount('error')).toBe(0);
});

it.each([new Error('callback failed'), 'domain rejection'])(
  'rolls back and preserves the original callback failure %s',
  async (error) => {
    const { pool, query, release } = fixture();
    await expect(
      withTransaction(pool, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(false);
  },
);

it('also rolls back a callback that throws synchronously', async () => {
  const { pool, query, release } = fixture();
  const error = new Error('synchronous callback failure');
  await expect(
    withTransaction(pool, () => {
      throw error;
    }),
  ).rejects.toBe(error);
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
  expect(release).toHaveBeenCalledWith(false);
});

it('does not resolve before COMMIT has completed', async () => {
  const { pool, query, release } = fixture();
  let finishCommit: (() => void) | undefined;
  let commitStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    commitStarted = resolve;
  });
  query.mockImplementation(async (sql) => {
    if (sql === 'COMMIT') {
      commitStarted?.();
      await new Promise<void>((resolve) => {
        finishCommit = resolve;
      });
    }
    return { command: sql, rowCount: null, oid: 0, rows: [], fields: [] };
  });
  let resolved = false;
  const result = withTransaction(pool, async () => 42).then((value) => {
    resolved = true;
    return value;
  });
  await started;
  try {
    await nextTurn();
    expect(resolved).toBe(false);
    expect(release).not.toHaveBeenCalled();
  } finally {
    finishCommit?.();
  }
  expect(await result).toBe(42);
});

it('attempts rollback after a failed COMMIT, discards the client and never retries work', async () => {
  const { pool, query, release } = fixture();
  const error = new Error('commit failed');
  query.mockImplementation(async (sql) => {
    if (sql === 'COMMIT') throw error;
    return { command: sql, rowCount: null, oid: 0, rows: [], fields: [] };
  });
  const work = jest.fn(async () => 42);
  await expect(withTransaction(pool, work)).rejects.toBe(error);
  expect(work).toHaveBeenCalledTimes(1);
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(true);
});

it('rejects a COMMIT acknowledged as ROLLBACK instead of reporting success', async () => {
  const { pool, query, release } = fixture();
  query.mockImplementation(async (sql) => ({
    command: sql === 'COMMIT' ? 'ROLLBACK' : sql,
    rowCount: null,
    oid: 0,
    rows: [],
    fields: [],
  }));
  await expect(withTransaction(pool, async () => 42)).rejects.toThrow(/commit.*not confirmed/i);
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
  expect(release).toHaveBeenCalledWith(true);
});

it('retains both the original and rollback failure and discards the connection', async () => {
  const { pool, client, query, release } = fixture();
  const original = new Error('original failure');
  const rollback = new Error('rollback failed');
  query.mockResolvedValueOnce({ command: 'BEGIN', rowCount: null, oid: 0, rows: [], fields: [] });
  query.mockRejectedValueOnce(rollback);
  const result = withTransaction(pool, async () => {
    throw original;
  });
  await expect(result).rejects.toBeInstanceOf(AggregateError);
  await expect(result).rejects.toMatchObject({ errors: [original, rollback], cause: original });
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(true);
  expect(client.listenerCount('error')).toBe(0);
});

it('handles an owned-client error between queries and prevents committing afterward', async () => {
  const { pool, client, query, release } = fixture();
  const existing = jest.fn();
  client.on('error', existing);
  const error = new Error('connection lost');
  await expect(
    withTransaction(pool, async () => {
      client.emit('error', error);
      return 42;
    }),
  ).rejects.toBe(error);
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
  expect(release).toHaveBeenCalledWith(true);
  expect(existing).toHaveBeenCalledWith(error);
  expect(client.listeners('error')).toEqual([existing]);
});
