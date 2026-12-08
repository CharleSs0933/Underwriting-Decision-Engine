import type { Pool, PoolClient } from 'pg';

/** Owns one client; work must await all queries and leave transaction control/release to this helper. */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let began = false;
  let discard = false;
  let connectionFailure: Error | undefined;
  const onError = (error: Error) => {
    connectionFailure ??= error;
    discard = true;
  };
  client.on('error', onError);

  try {
    try {
      await client.query('BEGIN');
    } catch (error) {
      discard = true;
      throw error;
    }
    began = true;
    if (connectionFailure) throw connectionFailure;

    const result = await work(client);
    if (connectionFailure) throw connectionFailure;

    try {
      const committed = await client.query('COMMIT');
      // PostgreSQL acknowledges COMMIT with ROLLBACK when an earlier SQL error was swallowed.
      if (committed.command !== 'COMMIT') throw new Error('Transaction commit was not confirmed');
    } catch (error) {
      discard = true;
      throw error;
    }
    return result;
  } catch (error) {
    let failure = error;
    if (began) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        discard = true;
        failure = new AggregateError(
          [error, rollbackError],
          'Transaction failed and rollback failed',
          {
            cause: error,
          },
        );
      }
    }
    throw failure;
  } finally {
    client.removeListener('error', onError);
    client.release(discard);
  }
}
