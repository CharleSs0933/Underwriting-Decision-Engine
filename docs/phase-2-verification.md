# Phase 2 verification

This record distinguishes implemented behavior from checks actually executed. Earlier feature evidence
is recorded in [migration verification](../migrations/README.md) and
[Phase 1 verification](phase-1-verification.md).

## Feature 2.4 - PostgreSQL Connection Pooling

Date: 2026-12-08 (Asia/Saigon).

The existing foundation already creates one shared application pool with configurable capacity,
connection/idle/query timeouts, safe idle-error handling, startup/readiness probes and graceful
dependency cleanup. Feature 2.4 adds direct tests for that behavior; no runtime implementation,
configuration, dependency, schema or migration changes were needed.

### Checks and evidence

| Check                                 | Evidence                                                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration and idle-error handling | Four unit cases construct the real pool with default/custom settings and exercise its application error listener without opening database connections. Driver messages, credentials and unknown error codes are excluded from logs.                                                                           |
| Capacity, queueing and reuse          | With a configured maximum of two, two clients use distinct PostgreSQL backends, a third acquisition waits, and releasing a client gives that same backend to the waiter.                                                                                                                                      |
| Acquisition timeout and recovery      | With one slot held, a second acquisition times out, leaves no queued waiter, and queries succeed after the slot is released.                                                                                                                                                                                  |
| Idle eviction                         | A released client is removed after the configured idle timeout; the next query establishes a different backend.                                                                                                                                                                                               |
| Query timeout and recovery            | The server reports the configured statement timeout. A slow `pg_sleep` query uses a longer client deadline so PostgreSQL must return cancellation SQLSTATE `57014`; a normal query then succeeds through the same pool. Unit tests separately verify that both timeout settings are forwarded by the factory. |
| Idle connection loss                  | The test tags its pool session with a unique application name. The observer matches that marker, PID, current database, login and idle state before terminating it. The idle pool emits a handled error and a subsequent query uses a replacement backend successfully.                                       |
| Draining                              | `pool.end()` remains pending while a client is checked out; the client can finish work, release permits shutdown to finish, and the ended pool rejects new queries.                                                                                                                                           |
| Existing lifecycle behavior           | The full unit suite retains startup failure, safe readiness responses, HTTP draining and bounded shutdown coverage. Pool draining is tested directly; the new suite does not claim full process-signal verification.                                                                                          |

Focused commands:

```powershell
node node_modules/jest/bin/jest.js --runInBand --selectProjects unit --runTestsByPath src/tests/unit/database.test.ts
npm run test:integration -- --runTestsByPath src/tests/integration/database-pool.test.ts
npm run check
git diff --check
```

Final results: `npm run check` passed typecheck, ESLint, formatting, the production build and all 71
unit tests across nine suites. The focused PostgreSQL pool suite passed all six integration tests.
`git diff --check` also passed. The four new unit cases and six real database tests passed against the
existing implementation; no runtime defect was found and no production code was changed.

### Test isolation and requirements

Set `TEST_DATABASE_URL` to a reachable dedicated database ending in `_test`. The suite verifies both
the configured path and the actual database name before creating test pools or terminating a session.
It uses the existing `createDatabase` factory with explicit test settings. Redis is not contacted; the
Redis URL supplied to the common configuration parser is only a syntactically valid placeholder.

The test login must be able to terminate a backend owned by that same login. No grants, service
restarts, migrations, schema resets or business-data writes are performed by this suite. Tests track
checked-out clients, release them during cleanup, end every pool, and close the observer connection.
Missing configuration fails clearly rather than skipping tests or falling back to `.env`.

### Environment and limits

The focused tests passed against an isolated PostgreSQL 17.0 instance on a loopback-only temporary
port, using Node 25.9.0. A fresh database was provisioned solely for the pool tests; it had no public
tables before or after the run. After the suite, PostgreSQL reported zero remaining sessions with the
application pool's name in that test database. The development database and `.env` were not used or
changed. The temporary PostgreSQL instance was stopped after verification.

The declared Node 26 and Docker/PostgreSQL 18 targets remain unverified in this session. The separate
PostgreSQL/Redis connectivity test was not part of this focused run. The broader integration suite,
workload tuning, transaction helper and query utilities remain in their assigned features.

Feature 2.4 stopped at the approval boundary for Feature 2.5. No Git commit or push was performed.

## Feature 2.5 - Transaction Management

Date: 2026-12-08 (Asia/Saigon).

Added `withTransaction<T>(pool, work)` with one checked-out client, `BEGIN`, awaited work, confirmed
`COMMIT`, rollback on failure and release in `finally`. Beginning/committing failures and connection
errors discard the client. A rollback failure produces an `AggregateError` retaining the primary and
cleanup errors. The callback is never retried automatically. The pool factory, migration runner,
business schema, configuration and dependencies are unchanged.

### Focused coverage

- Unit tests cover typed results, exact-client query routing, acquisition/BEGIN failure, asynchronous
  and synchronous callback failure, pending commit, failed/unconfirmed commit, rollback failure,
  connection errors between queries and listener/release cleanup.
- Real PostgreSQL tests verify that a separate observer sees related writes only after commit, that
  callback/SQL failures leave no partial rows, that a clean client can be reused, that a swallowed SQL
  error cannot produce false success and that a deferred unique constraint fails at `COMMIT` after
  the callback has completed.
- The integration suite uses a one-slot pool to expose release leaks. It checks the configured and
  actual database names end in `_test`, requires no Redis or application migrations, and creates a
  locally generated scratch table. Cleanup drops only that table and closes pool/observer clients.
  The test login must have table creation/deletion permission in the dedicated test database.

Commands:

```powershell
node node_modules/jest/bin/jest.js --runInBand --selectProjects unit --runTestsByPath src/tests/unit/transaction.test.ts
npm run test:integration -- --runTestsByPath src/tests/integration/transaction.test.ts
npm run check
git diff --check
```

The first unit run failed because the transaction module did not exist. After implementation, all 11
focused unit tests and five real-PostgreSQL transaction tests passed. The tests run against an isolated
PostgreSQL 17.0 instance using Node 25.9.0; the declared Node 26 and Docker/PostgreSQL 18 targets remain
separate, unverified checks. No development database or `.env` was used or changed.

### Final results and check limitation

- Type checking passed. `npm test` passed the production build and all 82 unit tests across ten suites.
- The focused transaction integration command passed all five tests against a fresh `_test` database.
  After cleanup, that database contained zero public tables and zero remaining application-pool
  sessions. No business migrations were applied; the temporary PostgreSQL instance was stopped after
  verification.
- `git diff --check` passed.
- Unmodified `npm run check` stopped at ESLint with 18 errors in the locally generated, Git-ignored
  `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`: unused variables and undefined
  `process`. That file is outside Feature 2.5 and was not edited. The helper's aggregate-error lint
  issue was fixed while preserving both errors and the original cause.
- The following checks passed while excluding only that generated runtime tree; no repository lint
  configuration or package scripts were changed:

```powershell
npm run lint -- --ignore-pattern '.github/modernize/.runtime/**'
npm run format:check -- '!.github/modernize/.runtime/**'
```

The umbrella check is not reported as passing. Connection-loss/rollback-failure combinations are
covered by unit failure injection; the five real database tests prove the commit and rollback behavior
described above, not every network-failure scenario or the broader Feature 2.8 suite.

Feature 2.6 requires explicit confirmation before work starts. No Git commit or push is performed by
this feature workflow.
