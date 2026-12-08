import { Writable } from 'node:stream';
import { createDatabase } from '../../config/database';
import { parseEnv } from '../../config/env';
import { createLogger } from '../../infrastructure/logging/logger';

const urls = {
  DATABASE_URL: 'postgresql://test:synthetic-password@127.0.0.1:1/underwriting_test',
  REDIS_URL: 'redis://127.0.0.1:1',
};

describe('PostgreSQL pool configuration', () => {
  it.each([
    [
      {},
      {
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000,
        query_timeout: 5000,
        statement_timeout: 5000,
      },
    ],
    [
      {
        DB_POOL_MAX: '3',
        DB_IDLE_TIMEOUT_MS: '4000',
        DB_CONNECT_TIMEOUT_MS: '600',
        DB_QUERY_TIMEOUT_MS: '700',
      },
      {
        max: 3,
        idleTimeoutMillis: 4000,
        connectionTimeoutMillis: 600,
        query_timeout: 700,
        statement_timeout: 700,
      },
    ],
  ])(
    'passes validated defaults and overrides to the real pool (%j)',
    async (overrides, expected) => {
      const pool = createDatabase(parseEnv({ ...urls, ...overrides }), createLogger('silent'));
      try {
        expect(pool.options).toMatchObject({
          ...expected,
          connectionString: urls.DATABASE_URL,
          application_name: 'underwriting-decision-engine',
        });
        expect(pool.totalCount).toBe(0);
      } finally {
        await pool.end();
      }
    },
  );

  it.each([
    ['ECONNREFUSED', 'ECONNREFUSED'],
    ['private-error-code', undefined],
  ])('handles idle errors safely for code %s', async (code, expectedCode) => {
    let output = '';
    const sink = new Writable({
      write(chunk, _encoding, done) {
        output += chunk.toString();
        done();
      },
    });
    const pool = createDatabase(parseEnv(urls), createLogger('info', sink));
    const error = Object.assign(new Error(urls.DATABASE_URL), { code });
    try {
      expect(() => pool.emit('error', error)).not.toThrow();
      const entry = JSON.parse(output.trim());
      expect(entry).toMatchObject({ component: 'postgres_pool', errorType: 'Error' });
      expect(entry.errorCode).toBe(expectedCode);
      expect(output).not.toContain('synthetic-password');
      expect(output).not.toContain('private-error-code');
    } finally {
      await pool.end();
    }
  });
});
