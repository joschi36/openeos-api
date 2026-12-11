import { INVALID_WHERE_VALUES_BEHAVIOR } from '../../../config/where-values';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { Event, TaxRate, User } from '../../../database/entities';
import { GatewayService } from '../../gateway/gateway.service';
import { OrganizationsService } from '../../organizations/organizations.service';
import { PinCredentialsService } from '../../waiters/pin-credentials.service';
import { TaxRatesService } from '../../tax-rates/tax-rates.service';
import { TestOrderCleanupService } from '../test-order-cleanup.service';
import { DemoEventService } from './demo-event.service';

/**
 * Demo-Veranstaltung gegen ein echtes Postgres: Anlegen, nur eine je
 * Organisation, Inhalt und hartes Loeschen ohne Reste.
 *
 * Laeuft nur mit einer Wegwerf-Datenbank, z. B.
 *
 *   TEST_ORDERS_DATABASE_URL=postgres://openeos@127.0.0.1:5432/openeos_demo_scratch pnpm test demo-event.db
 *
 * Der Name der Datenbank muss auf `_test` oder `_scratch` enden.
 */
const TEST_DB = process.env.TEST_ORDERS_DATABASE_URL;
const describeWithDb = TEST_DB ? describe : describe.skip;

describeWithDb('DemoEventService against Postgres', () => {
  let ds: DataSource;
  let service: DemoEventService;
  const orgIds: string[] = [];
  const gateway = {
    notifyEventStatusChanged: jest.fn(),
    notifyWaiterUpdated: jest.fn(),
    notifyTablesUpdated: jest.fn(),
    notifyOrderUpdated: jest.fn(),
    notifyMenuRefresh: jest.fn(),
  } as unknown as GatewayService;

  beforeAll(async () => {
    const name = new URL(TEST_DB!).pathname.replace(/^\//, '');
    if (!/_(test|scratch)$/.test(name)) {
      throw new Error(
        `Database "${name}" does not end in _test/_scratch — aborting.`,
      );
    }
    ds = new DataSource({
      invalidWhereValuesBehavior: INVALID_WHERE_VALUES_BEHAVIOR,
      type: 'postgres',
      url: TEST_DB,
      entities: [
        path.join(__dirname, '../../../database/entities/*.entity.ts'),
      ],
      migrations: [path.join(__dirname, '../../../database/migrations/*.ts')],
      migrationsRun: true,
      logging: false,
    });
    await ds.initialize();
    const config = {
      get: (_key: string, fallback?: unknown) => fallback,
    } as unknown as ConfigService;
    service = new DemoEventService(
      ds.getRepository(Event),
      {
        checkPermission: jest.fn().mockResolvedValue({}),
      } as unknown as OrganizationsService,
      new PinCredentialsService(ds, config),
      new TestOrderCleanupService(gateway),
      config,
      gateway,
      new TaxRatesService(ds.getRepository(TaxRate)),
    );
  }, 180_000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      if (orgIds.length) {
        await ds.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [
          orgIds,
        ]);
      }
      await ds.destroy();
    }
  });

  async function q<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    return await ds.query(sql, params);
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const [row] = await q<{ n: string }>(sql, params);
    return Number(row.n);
  }

  async function seedOrg(
    options: { mode?: string; locale?: string; vatExempt?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    orgIds.push(id);
    await q(
      `INSERT INTO organizations (id, name, slug, support_pin, country, operating_mode, settings)
       VALUES ($1, 'Testverein', $2, '123456', 'DE', $3, $4)`,
      [
        id,
        `testverein-${id}`,
        options.mode ?? 'full',
        JSON.stringify({
          currency: 'EUR',
          timezone: 'Europe/Berlin',
          ...(options.locale ? { locale: options.locale } : {}),
          vatExempt: options.vatExempt ?? false,
        }),
      ],
    );
    return id;
  }

  const user = { id: randomUUID(), preferences: {} } as unknown as User;

  beforeAll(async () => {
    await q(
      `INSERT INTO users (id, email, first_name, last_name)
       VALUES ($1, $2, 'Demo', 'Tester')`,
      [user.id, `demo-${user.id}@example.test`],
    );
  });

  afterAll(async () => {
    if (ds?.isInitialized) {
      await q(`DELETE FROM users WHERE id = $1`, [user.id]).catch(() => []);
    }
  });

  it('creates a complete, playable demo once per organization', async () => {
    const orgId = await seedOrg();
    const now = new Date();
    const first = await service.create(orgId, user, now);

    expect(first.created).toBe(true);
    expect(first.started).toBe(true);
    expect(first.event).toMatchObject({
      name: 'Sommerfest Musterverein',
      isDemo: true,
      status: 'test',
      billingStatus: 'none',
    });
    expect(first.counts).toMatchObject({
      categories: 5,
      products: 17,
      tables: 10,
      orders: 30,
    });
    expect(first.waiters).toHaveLength(2);
    for (const waiter of first.waiters) expect(waiter.pin).toMatch(/^\d{4}$/);
    expect(
      await count(
        `SELECT count(*) AS n FROM pin_credentials WHERE organization_id = $1`,
        [orgId],
      ),
    ).toBe(2);

    const eventId = first.event.id;
    // Alles Testbestellungen mit Testzahlungen, Summen stimmen.
    expect(
      await count(
        `SELECT count(*) AS n FROM orders WHERE event_id = $1 AND NOT is_test`,
        [eventId],
      ),
    ).toBe(0);
    const methods = await q<{ m: string }>(
      `SELECT DISTINCT p.payment_method::text AS m FROM payments p
         JOIN orders o ON o.id = p.order_id WHERE o.event_id = $1`,
      [eventId],
    );
    expect(new Set(methods.map((r) => r.m))).toEqual(
      new Set(['test_cash', 'test_card']),
    );
    expect(
      await count(
        `SELECT count(*) AS n FROM orders o
          WHERE o.event_id = $1 AND o.total <> o.subtotal + o.pfand_total`,
        [eventId],
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM orders o WHERE o.event_id = $1
           AND o.payment_status = 'paid'
           AND o.paid_amount <> (SELECT sum(amount) FROM payments p WHERE p.order_id = o.id)`,
        [eventId],
      ),
    ).toBe(0);
    // Kueche hat offene Positionen; Getraenke tragen Pfand.
    expect(
      await count(
        `SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE o.event_id = $1 AND i.production_station_id IS NOT NULL AND i.status = 'pending'`,
        [eventId],
      ),
    ).toBeGreaterThan(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE o.event_id = $1 AND i.deposit_amount > 0`,
        [eventId],
      ),
    ).toBeGreaterThan(0);
    // Alle Beispiele liegen im Zeitraum der Veranstaltung (auch kurz nach
    // Mitternacht, wenn sie in den Vortag reichen).
    expect(
      await count(
        `SELECT count(*) AS n FROM orders o JOIN events e ON e.id = o.event_id
          WHERE o.event_id = $1 AND o.created_at < e.start_date`,
        [eventId],
      ),
    ).toBe(0);
    // Bestellnummern eindeutig.
    expect(
      await count(
        `SELECT count(DISTINCT order_number) AS n FROM orders WHERE event_id = $1`,
        [eventId],
      ),
    ).toBe(30);
    // Helferplan als Entwurf mit Schichten, Wertmarke an der Veranstaltung.
    const [plan] = await q<{ status: string }>(
      `SELECT status::text FROM shift_plans WHERE event_id = $1`,
      [eventId],
    );
    expect(plan.status).toBe('draft');
    expect(first.counts.shifts).toBeGreaterThan(5);
    expect(
      await count(`SELECT count(*) AS n FROM token_types WHERE event_id = $1`, [
        eventId,
      ]),
    ).toBe(1);

    // Zweiter Klick: dieselbe Demo, keine zweite.
    const second = await service.create(orgId, user, now);
    expect(second.created).toBe(false);
    expect(second.event.id).toBe(eventId);
    expect(second.waiters).toEqual([]);
    expect(
      await count(
        `SELECT count(*) AS n FROM events WHERE organization_id = $1 AND is_demo`,
        [orgId],
      ),
    ).toBe(1);

    // Auch an der Anwendung vorbei: hoechstens eine Demo je Organisation.
    await expect(
      q(
        `INSERT INTO events (organization_id, name, status, is_demo)
         VALUES ($1, 'Zweite Demo', 'inactive', true)`,
        [orgId],
      ),
    ).rejects.toThrow(/UQ_events_one_demo_per_org/);
  }, 60_000);

  it('stays inactive when another event is running and never takes over the tills', async () => {
    const orgId = await seedOrg();
    const [real] = await q<{ id: string }>(
      `INSERT INTO events (organization_id, name, status, billing_status)
       VALUES ($1, 'Echtes Fest', 'active', 'paid') RETURNING id`,
      [orgId],
    );
    const result = await service.create(orgId, user);
    expect(result.started).toBe(false);
    expect(result.event.status).toBe('inactive');
    const [row] = await q<{ status: string }>(
      `SELECT status::text FROM events WHERE id = $1`,
      [real.id],
    );
    expect(row.status).toBe('active');
  }, 60_000);

  it('creates no payments and no deposit in orders-only mode and uses English for English organizations', async () => {
    const orgId = await seedOrg({ mode: 'orders_only', locale: 'en' });
    const result = await service.create(orgId, user);
    expect(result.event.name).toBe('Summer Fair Sample Club');
    const eventId = result.event.id;
    expect(
      await count(
        `SELECT count(*) AS n FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.event_id = $1`,
        [eventId],
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM orders WHERE event_id = $1 AND pfand_total > 0`,
        [eventId],
      ),
    ).toBe(0);
  }, 60_000);

  it('uses 0 % VAT for VAT-exempt clubs', async () => {
    const orgId = await seedOrg({ vatExempt: true });
    const result = await service.create(orgId, user);
    expect(
      await count(
        `SELECT count(*) AS n FROM products WHERE event_id = $1 AND tax_rate <> 0`,
        [result.event.id],
      ),
    ).toBe(0);
  }, 60_000);

  it('hard-deletes the demo without leftovers, but keeps a shared deposit type', async () => {
    const orgId = await seedOrg();
    const [ownPfand] = await q<{ id: string }>(
      `INSERT INTO pfand_types (organization_id, name, amount) VALUES ($1, 'Becher', 2) RETURNING id`,
      [orgId],
    );
    const result = await service.create(orgId, user);
    const eventId = result.event.id;
    const meta = result.event.settings.demo as {
      tableAreaId: string;
      createdPfandTypeId: string | null;
    };
    expect(meta.createdPfandTypeId).toBeNull();

    await service.removeEvent(result.event);

    for (const [table, column] of [
      ['events', 'id'],
      ['orders', 'event_id'],
      ['categories', 'event_id'],
      ['products', 'event_id'],
      ['production_stations', 'event_id'],
      ['shift_plans', 'event_id'],
      ['token_types', 'event_id'],
    ]) {
      expect(
        await count(`SELECT count(*) AS n FROM ${table} WHERE ${column} = $1`, [
          eventId,
        ]),
      ).toBe(0);
    }
    expect(
      await count(
        `SELECT count(*) AS n FROM orders WHERE organization_id = $1`,
        [orgId],
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM payments p WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = p.order_id)`,
        [],
      ),
    ).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM table_areas WHERE id = $1`, [
        meta.tableAreaId,
      ]),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM dining_tables WHERE organization_id = $1`,
        [orgId],
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM waiters WHERE organization_id = $1`,
        [orgId],
      ),
    ).toBe(0);
    expect(
      await count(
        `SELECT count(*) AS n FROM pin_credentials WHERE organization_id = $1`,
        [orgId],
      ),
    ).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM pfand_types WHERE id = $1`, [
        ownPfand.id,
      ]),
    ).toBe(1);

    // Danach laesst sich wieder eine Demo anlegen.
    const again = await service.create(orgId, user);
    expect(again.created).toBe(true);
  }, 60_000);

  it('removes the demo deposit type it created, and deletes expired demos', async () => {
    const orgId = await seedOrg();
    const result = await service.create(orgId, user);
    const meta = result.event.settings.demo as { createdPfandTypeId: string };
    expect(meta.createdPfandTypeId).toBeTruthy();

    await q(
      `UPDATE events SET created_at = now() - interval '31 days' WHERE id = $1`,
      [result.event.id],
    );
    const deleted = await service.purgeExpired();
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(
      await count(`SELECT count(*) AS n FROM events WHERE id = $1`, [
        result.event.id,
      ]),
    ).toBe(0);
    expect(
      await count(`SELECT count(*) AS n FROM pfand_types WHERE id = $1`, [
        meta.createdPfandTypeId,
      ]),
    ).toBe(0);
  }, 60_000);
});
