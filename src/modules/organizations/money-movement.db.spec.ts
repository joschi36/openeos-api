import { INVALID_WHERE_VALUES_BEHAVIOR } from '../../config/where-values';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Organization, User, UserOrganization } from '../../database/entities';
import { OrganizationsService } from './organizations.service';

/**
 * `OrganizationsService.hasMoneyMovement` gegen ein echtes Postgres: nach
 * der ersten echten Geldbewegung ist die Waehrung gesperrt (Design §2).
 * Testzahlungen und Testbuchungen zaehlen nicht.
 *
 *   TEST_ORDERS_DATABASE_URL=postgres://openeos:openeos@127.0.0.1:5545/openeos_scratch pnpm test money-movement.db
 *
 * Name muss auf `_test` oder `_scratch` enden.
 */
const TEST_DB = process.env.TEST_ORDERS_DATABASE_URL;
const describeWithDb = TEST_DB ? describe : describe.skip;

describeWithDb('OrganizationsService.hasMoneyMovement against Postgres', () => {
  let ds: DataSource;
  let service: OrganizationsService;
  const orgIds: string[] = [];

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const name = new URL(TEST_DB!).pathname.replace(/^\//, '');
    if (!/_(test|scratch)$/.test(name)) {
      throw new Error(`Database "${name}" does not end in _test/_scratch`);
    }
    ds = new DataSource({
      invalidWhereValuesBehavior: INVALID_WHERE_VALUES_BEHAVIOR,
      type: 'postgres',
      url: TEST_DB,
      entities: [path.join(__dirname, '../../database/entities/*.entity.ts')],
      migrations: [path.join(__dirname, '../../database/migrations/*.ts')],
      migrationsRun: true,
      logging: false,
    });
    await ds.initialize();
    const none = undefined as never;
    service = new OrganizationsService(
      ds.getRepository(Organization),
      ds.getRepository(User),
      ds.getRepository(UserOrganization),
      none,
      ds,
      none,
      none,
      none,
      { isSelfHosted: false, multiTenant: true } as never,
      none,
    );
  }, 180_000);

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    for (const id of orgIds) {
      await ds.query(
        `DELETE FROM cashbook_entries WHERE organization_id = $1`,
        [id],
      );
      await ds.query(`DELETE FROM pfand_returns WHERE organization_id = $1`, [
        id,
      ]);
      await ds.query(
        `DELETE FROM token_transactions WHERE organization_id = $1`,
        [id],
      );
      await ds.query(
        `DELETE FROM payments WHERE order_id IN
           (SELECT id FROM orders WHERE organization_id = $1)`,
        [id],
      );
      await ds.query(`DELETE FROM orders WHERE organization_id = $1`, [id]);
      await ds.query(`DELETE FROM events WHERE organization_id = $1`, [id]);
      await ds.query(`DELETE FROM organizations WHERE id = $1`, [id]);
    }
    await ds.destroy();
  });

  /** Organisation mit Veranstaltung, ohne jede Buchung. */
  async function org(): Promise<{ id: string; eventId: string }> {
    const id = randomUUID();
    orgIds.push(id);
    await ds.query(
      `INSERT INTO organizations (id, name, slug, support_pin, country, settings)
       VALUES ($1, 'Verein', $2, '123456', 'CH', '{"currency":"CHF"}')`,
      [id, `geld-${id}`],
    );
    const [event] = await ds.query<{ id: string }[]>(
      `INSERT INTO events (organization_id, name, status)
       VALUES ($1, 'Fest', 'active') RETURNING id`,
      [id],
    );
    return { id, eventId: event.id };
  }

  async function payment(
    o: { id: string; eventId: string },
    method: string,
    isTest: boolean,
  ): Promise<void> {
    const [order] = await ds.query<{ id: string }[]>(
      `INSERT INTO orders (organization_id, event_id, order_number,
         daily_number, is_test, total, paid_amount, payment_status)
       VALUES ($1, $2, $3, 1, $4, 5, 5, 'paid') RETURNING id`,
      [o.id, o.eventId, `20261206-${randomUUID().slice(0, 8)}`, isTest],
    );
    await ds.query(
      `INSERT INTO payments (order_id, amount, payment_method, payment_provider, status)
       VALUES ($1, 5, $2, 'cash', 'captured')`,
      [order.id, method],
    );
  }

  it('no movement: false', async () => {
    const o = await org();
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(false);
  });

  it('only test payments (and test bookings): false', async () => {
    const o = await org();
    await payment(o, 'test_cash', true);
    await payment(o, 'test_card', true);
    await ds.query(
      `INSERT INTO token_transactions (organization_id, event_id, kind,
         transaction_number, total_amount, payment_method, is_test)
       VALUES ($1, $2, 'sale', 'T-1', 5, 'cash', true)`,
      [o.id, o.eventId],
    );
    await ds.query(
      `INSERT INTO pfand_returns (organization_id, event_id, total_amount, is_test)
       VALUES ($1, $2, 2, true)`,
      [o.id, o.eventId],
    );
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(false);
  });

  it('a real payment: true', async () => {
    const o = await org();
    await payment(o, 'cash', false);
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(true);
  });

  it('a token transaction: true', async () => {
    const o = await org();
    await ds.query(
      `INSERT INTO token_transactions (organization_id, event_id, kind,
         transaction_number, total_amount, payment_method, is_test)
       VALUES ($1, $2, 'sale', 'T-1', 5, 'cash', false)`,
      [o.id, o.eventId],
    );
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(true);
  });

  it('a Pfand return: true', async () => {
    const o = await org();
    await ds.query(
      `INSERT INTO pfand_returns (organization_id, event_id, total_amount, is_test)
       VALUES ($1, $2, 2, false)`,
      [o.id, o.eventId],
    );
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(true);
  });

  it('a cashbook entry: true', async () => {
    const o = await org();
    await ds.query(
      `INSERT INTO cashbook_entries (organization_id, business_date, type, amount)
       VALUES ($1, current_date, 'deposit', 50)`,
      [o.id],
    );
    await expect(service.hasMoneyMovement(o.id)).resolves.toBe(true);
  });
});
