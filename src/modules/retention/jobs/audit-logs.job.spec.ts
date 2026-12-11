import { AuditLogsJob } from './audit-logs.job';
import type { RetentionRunContext } from '../retention.types';

/*
 * Belastete Karte mit abweichendem Betrag (Design §3) und ihre Pruefung
 * sind Kassennachweise: nach 90 Tagen nicht geloescht, nur pseudonymisiert.
 */
describe('AuditLogsJob evidence actions', () => {
  async function evidenceActions(): Promise<string[]> {
    const calls: { sql: string; params: unknown[] }[] = [];
    const ctx = {
      now: new Date('2027-06-01T00:00:00Z'),
      dryRun: false,
      config: { auditLogDays: 90, runLogYears: 3 },
      manager: {
        query: (sql: string, params: unknown[]) => {
          calls.push({ sql, params });
          return Promise.resolve([{ n: 0 }]);
        },
      },
      removed: () => undefined,
      note: () => undefined,
      afterCommit: () => undefined,
    } as unknown as RetentionRunContext;

    await new AuditLogsJob().run(ctx);

    const deletion = calls.find((c) =>
      c.sql.includes('DELETE FROM admin_audit_logs'),
    );
    expect(deletion?.sql).toContain('NOT (action::text = ANY($2::text[])');
    return deletion?.params[1] as string[];
  }

  it('keeps payment_total_mismatch and payment_review_resolved', async () => {
    expect(await evidenceActions()).toEqual(
      expect.arrayContaining([
        'payment_total_mismatch',
        'payment_review_resolved',
      ]),
    );
  });
});
