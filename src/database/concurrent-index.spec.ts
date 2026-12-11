import type { QueryRunner } from 'typeorm';
import { AddPaymentTotalMismatchReview1845050000000 } from './migrations/1845050000000-AddPaymentTotalMismatchReview';
import { CreatePaymentTransactions1845060000000 } from './migrations/1845060000000-CreatePaymentTransactions';

/*
 * Die Indizes fuer die Suche nach einer Transaktions-ID (`payments`,
 * `token_transactions`) entstehen ohne Schreibsperre (CONCURRENTLY), also
 * ausserhalb der Transaktion der Migrationen — ohne `transaction = false`,
 * das TypeORM im Modus `all` ablehnt. Alles andere bleibt in der
 * Transaktion.
 */
function recorder(invalidIndex = false) {
  const steps: string[] = [];
  let inTransaction = true;
  const runner = {
    commitTransaction: jest.fn(() => {
      if (!inTransaction) throw new Error('COMMIT without a transaction');
      inTransaction = false;
      steps.push('COMMIT');
      return Promise.resolve();
    }),
    startTransaction: jest.fn(() => {
      if (inTransaction) throw new Error('BEGIN inside a transaction');
      inTransaction = true;
      steps.push('BEGIN');
      return Promise.resolve();
    }),
    query: jest.fn((sql: string) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (/CONCURRENTLY|ALTER TYPE/.test(compact) && inTransaction) {
        throw new Error(`inside a transaction: ${compact}`);
      }
      if (/^(CREATE TABLE|ALTER TABLE|DROP TABLE)/.test(compact)) {
        if (!inTransaction) throw new Error(`outside: ${compact}`);
      }
      steps.push(compact);
      return Promise.resolve(
        compact.startsWith('SELECT 1 FROM pg_index') && invalidIndex ? [1] : [],
      );
    }),
  };
  const done = () => {
    // TypeORM schliesst die Transaktion der Migration selbst ab.
    expect(inTransaction).toBe(true);
    return steps;
  };
  return { runner: runner as unknown as QueryRunner, done };
}

const PAYMENTS_INDEX =
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_payments_provider_transaction_id" ON payments ((TRIM(provider_transaction_id))) WHERE provider_transaction_id IS NOT NULL';
const TOKEN_INDEX =
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_token_transactions_provider_transaction_id" ON token_transactions (organization_id, (TRIM(provider_transaction_id))) WHERE provider_transaction_id IS NOT NULL';
const invalidCheck = expect.stringMatching(
  /^SELECT 1 FROM pg_index .* NOT i\.indisvalid$/,
) as unknown;

describe('1845050000000 AddPaymentTotalMismatchReview', () => {
  const migration = new AddPaymentTotalMismatchReview1845050000000();

  it('does not set a per-migration transaction mode', () => {
    expect(migration).not.toHaveProperty('transaction');
  });

  it('up: enum values and the index outside the transaction, the column inside', async () => {
    const { runner, done } = recorder();
    await migration.up(runner);
    expect(done()).toEqual([
      'COMMIT',
      `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS 'payment_total_mismatch'`,
      `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS 'payment_review_resolved'`,
      'BEGIN',
      'COMMIT',
      invalidCheck,
      PAYMENTS_INDEX,
      'BEGIN',
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'`,
    ]);
  });

  it('up after an aborted build: drops the invalid index first', async () => {
    const { runner, done } = recorder(true);
    await migration.up(runner);
    const steps = done();
    const create = steps.indexOf(PAYMENTS_INDEX);
    expect(steps[create - 1]).toBe(
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_payments_provider_transaction_id"',
    );
  });

  it('down: index dropped concurrently outside the transaction', async () => {
    const { runner, done } = recorder();
    await migration.down(runner);
    expect(done()).toEqual([
      'COMMIT',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_payments_provider_transaction_id"',
      'BEGIN',
      'ALTER TABLE orders DROP COLUMN IF EXISTS metadata',
    ]);
  });
});

describe('1845060000000 CreatePaymentTransactions', () => {
  const migration = new CreatePaymentTransactions1845060000000();

  it('does not set a per-migration transaction mode', () => {
    expect(migration).not.toHaveProperty('transaction');
  });

  it('up: claim table in the transaction, token_transactions index concurrently outside', async () => {
    const { runner, done } = recorder();
    await migration.up(runner);
    const steps = done();
    expect(steps[0]).toMatch(
      /^CREATE TABLE IF NOT EXISTS payment_transactions .*PRIMARY KEY \(organization_id, provider, provider_transaction_id\)/,
    );
    expect(steps.slice(1)).toEqual([
      'COMMIT',
      invalidCheck,
      TOKEN_INDEX,
      'BEGIN',
    ]);
  });

  it('down: index dropped concurrently, then the table', async () => {
    const { runner, done } = recorder();
    await migration.down(runner);
    expect(done()).toEqual([
      'COMMIT',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_token_transactions_provider_transaction_id"',
      'BEGIN',
      'DROP TABLE IF EXISTS payment_transactions',
    ]);
  });
});
