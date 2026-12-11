import type { QueryRunner } from 'typeorm';
import { AddPaymentTotalMismatchReview1845050000000 } from './migrations/1845050000000-AddPaymentTotalMismatchReview';

/*
 * Finding 6 im Review von #224: der Index auf
 * `payments.provider_transaction_id` entsteht ohne Schreibsperre
 * (CONCURRENTLY), also ausserhalb der Transaktion der Migrationen — ohne
 * `transaction = false`, das TypeORM im Modus `all` ablehnt.
 */
function recorder(invalidIndex = false) {
  const steps: string[] = [];
  let inTransaction = true;
  const runner = {
    commitTransaction: jest.fn(() => {
      inTransaction = false;
      steps.push('COMMIT');
      return Promise.resolve();
    }),
    startTransaction: jest.fn(() => {
      inTransaction = true;
      steps.push('BEGIN');
      return Promise.resolve();
    }),
    query: jest.fn((sql: string) => {
      const compact = sql.replace(/\s+/g, ' ').trim();
      if (/CONCURRENTLY|ALTER TYPE/.test(compact) && inTransaction) {
        throw new Error(`inside a transaction: ${compact}`);
      }
      steps.push(compact);
      return Promise.resolve(
        compact.startsWith('SELECT 1 FROM pg_index') && invalidIndex ? [1] : [],
      );
    }),
  };
  return { runner: runner as unknown as QueryRunner, steps };
}

describe('1845050000000 AddPaymentTotalMismatchReview', () => {
  const migration = new AddPaymentTotalMismatchReview1845050000000();

  it('does not set a per-migration transaction mode', () => {
    expect(migration).not.toHaveProperty('transaction');
  });

  it('up: enum values and the index outside the transaction, the column inside', async () => {
    const { runner, steps } = recorder();
    await migration.up(runner);
    expect(steps).toEqual([
      'COMMIT',
      `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS 'payment_total_mismatch'`,
      `ALTER TYPE "admin_action" ADD VALUE IF NOT EXISTS 'payment_review_resolved'`,
      expect.stringMatching(/^SELECT 1 FROM pg_index .* NOT i\.indisvalid$/),
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "IDX_payments_provider_transaction_id" ON payments (provider_transaction_id) WHERE provider_transaction_id IS NOT NULL',
      'BEGIN',
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'`,
    ]);
  });

  it('up after an aborted build: drops the invalid index first', async () => {
    const { runner, steps } = recorder(true);
    await migration.up(runner);
    const create = steps.findIndex((s) => s.startsWith('CREATE INDEX'));
    expect(steps[create - 1]).toBe(
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_payments_provider_transaction_id"',
    );
  });

  it('down: index dropped concurrently outside the transaction', async () => {
    const { runner, steps } = recorder();
    await migration.down(runner);
    expect(steps).toEqual([
      'COMMIT',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_payments_provider_transaction_id"',
      'BEGIN',
      'ALTER TABLE orders DROP COLUMN IF EXISTS metadata',
    ]);
  });
});
