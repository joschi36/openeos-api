import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import {
  ErrorCodes,
  ErrorReasons,
} from '../../../common/constants/error-codes';
import { formatMoney, orgCurrency } from '../../../common/currency';
import { CronLockService } from '../../../common/redis/cron-lock.service';
import { vatRulesFor } from '../../../common/vat/country-vat-rules';
import {
  TaxRatesService,
  mapGermanTaxRate,
} from '../../tax-rates/tax-rates.service';
import {
  dayBoundsInZone,
  listEventDayKeys,
  shiftCalendarDaysInZone,
} from '../../../common/utils/event-schedule.util';
import { getOperatingMode } from '../../../common/utils/operating-mode.util';
import {
  isPfandChargedForFulfillment,
  pfandVatRate,
} from '../../../common/utils/pfand-policy';
import {
  Category,
  DiningTable,
  Event,
  Order,
  OrderItem,
  Organization,
  Payment,
  PfandType,
  Product,
  ProductionStation,
  Shift,
  ShiftJob,
  ShiftPlan,
  TableArea,
  TokenType,
  User,
  Waiter,
} from '../../../database/entities';
import {
  EventSettings,
  EventStatus,
} from '../../../database/entities/event.entity';
import { OrderItemStatus } from '../../../database/entities/order-item.entity';
import {
  OrderFulfillmentType,
  OrderSource,
  OrderStatus,
  PaymentStatus,
} from '../../../database/entities/order.entity';
import {
  PaymentMethod,
  PaymentTransactionStatus,
} from '../../../database/entities/payment.entity';
import { ShiftPlanStatus } from '../../../database/entities/shift-plan.entity';
import { GatewayService } from '../../gateway/gateway.service';
import {
  ORDER_NUMBER_LOCK_NAMESPACE,
  allocateOrderNumbers,
} from '../../orders/order-numbering';
import { orderStatusFromItems } from '../../orders/order-status';
import { applyOrderRounding } from '../../orders/order-totals';
import { OrganizationsService } from '../../organizations/organizations.service';
import { orderTaxTotal } from '../../print-jobs/receipt-tax.util';
import { PinCredentialsService } from '../../waiters/pin-credentials.service';
import { waiterSettings } from '../../waiters/waiter-operator';
import { retireEventWaiters } from '../../waiters/waiter-retire';
import { WAITER_COLORS } from '../../waiters/waiters.service';
import { EventPhaseService } from '../event-phase.service';
import { TestOrderCleanupService } from '../test-order-cleanup.service';
import {
  DemoContent,
  DemoLocale,
  demoContent,
  demoLocaleFor,
} from './demo-event-content';
import {
  DEMO_KITCHEN_PRODUCTS,
  demoOrderWindow,
  planDemoOrders,
} from './demo-order-plan';

/** Was die Demo ausserhalb der Veranstaltung angelegt hat (settings.demo). */
export interface DemoEventMeta {
  locale: DemoLocale;
  /** Tischbereich der Demo (organisationsweit, wird mit ihr geloescht). */
  tableAreaId: string | null;
  /** Von der Demo angelegte Pfandart (null: vorhandene mitbenutzt). */
  createdPfandTypeId: string | null;
}

export interface DemoEventWaiter {
  id: string;
  name: string;
  shortName: string | null;
  role: string;
  pin: string;
}

export interface DemoEventCreateResult {
  event: Event;
  /** false: es gab schon eine Demo, sie wird unveraendert geliefert. */
  created: boolean;
  /** Im Testmodus gestartet (sonst laeuft gerade eine andere Veranstaltung). */
  started: boolean;
  /** PINs der Demo-Bedienungen — nur beim Anlegen, nur dieses eine Mal. */
  waiters: DemoEventWaiter[];
  counts: {
    categories: number;
    products: number;
    tables: number;
    orders: number;
    shifts: number;
  };
}

const DAY_MS = 86_400_000;
/** Standard: Demo-Veranstaltungen nach 30 Tagen loeschen. */
const DEFAULT_RETENTION_DAYS = 30;

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Demo-Veranstaltung mit Beispieldaten: ein Klick, und die Organisation hat
 * ein bespielbares Fest — Karte mit Optionen und Pfand, Kueche, Tischplan,
 * zwei Bedienungen mit PIN, Helferplan und rund 30 Testbestellungen der
 * letzten Stunden, damit Dashboard und Statistik etwas zeigen.
 *
 * Sicherheitsnetz (siehe auch demo-event.policy.ts):
 * - Status immer `test` bzw. `inactive`; Freischalten, Abrechnen und
 *   Aktivieren lehnen Demos ab. Kostet nie etwas.
 * - Alle Bestellungen sind Testbestellungen (`is_test`) mit Testzahlungen:
 *   nie Kassenbuch, Kassenlade, DSFinV-K; TSE-Signaturen werden fuer Demos
 *   ganz uebersprungen (TseSigningService).
 * - Nicht in TSE-Automatik, § 146a-Mitteilung, Erinnerungsmails,
 *   Plattform-Statistik, Abrechnungsliste und Berichten ueber „Alle
 *   Veranstaltungen“.
 * - Hoechstens eine je Organisation (Index `UQ_events_one_demo_per_org`);
 *   Loeschen ist hart, samt Testbestellungen; nach
 *   DEMO_EVENT_RETENTION_DAYS raeumt ein Nachtlauf auf.
 * - Laeuft gerade eine andere Veranstaltung (aktiv oder Test), bleibt die
 *   Demo inaktiv — sie verdraengt nie ungefragt ein echtes Fest von den
 *   Kassen.
 */
@Injectable()
export class DemoEventService {
  private readonly logger = new Logger(DemoEventService.name);

  constructor(
    @InjectRepository(Event)
    private readonly eventRepository: Repository<Event>,
    private readonly organizationsService: OrganizationsService,
    private readonly pins: PinCredentialsService,
    private readonly testOrderCleanup: TestOrderCleanupService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => GatewayService))
    private readonly gateway: GatewayService,
    private readonly taxRates: TaxRatesService,
    @Optional() private readonly cronLock?: CronLockService,
    @Optional() private readonly eventPhase?: EventPhaseService,
  ) {}

  get retentionDays(): number {
    const raw = Number(
      this.configService.get<number>(
        'demoEvents.retentionDays',
        DEFAULT_RETENTION_DAYS,
      ),
    );
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETENTION_DAYS;
  }

  /** Die Demo der Organisation oder null. */
  async find(organizationId: string, user: User): Promise<Event | null> {
    await this.organizationsService.checkPermission(
      organizationId,
      user,
      'events',
    );
    return this.eventRepository.findOne({
      where: { organizationId, isDemo: true },
    });
  }

  /**
   * Demo anlegen. Gibt es schon eine, kommt sie unveraendert zurueck
   * (`created: false`) — ein Doppelklick legt keine zweite an.
   */
  async create(
    organizationId: string,
    user: User,
    now: Date = new Date(),
  ): Promise<DemoEventCreateResult> {
    await this.organizationsService.checkPermission(
      organizationId,
      user,
      'events',
    );

    const result = await this.eventRepository.manager.transaction(
      async (manager) => {
        // Je Organisation nacheinander: der zweite Klick wartet und findet
        // dann die fertige Demo.
        await manager.query(
          `SELECT id FROM organizations WHERE id = $1 FOR UPDATE`,
          [organizationId],
        );
        const existing = await manager.getRepository(Event).findOne({
          where: { organizationId, isDemo: true },
        });
        if (existing) {
          return {
            event: existing,
            created: false,
            started: existing.status === EventStatus.TEST,
            waiters: [],
            counts: await this.countContent(manager, existing.id),
          } satisfies DemoEventCreateResult;
        }
        const organization = await manager
          .getRepository(Organization)
          .findOneOrFail({ where: { id: organizationId } });
        return this.generate(manager, organization, user, now);
      },
    );

    if (result.created) {
      this.logger.log(
        `Demo event created in organization ${organizationId}: ${result.event.id} (${result.counts.orders} test orders, ${result.started ? 'test mode' : 'inactive'})`,
      );
      if (result.started) {
        this.gateway.notifyEventStatusChanged(organizationId, {
          eventId: result.event.id,
          organizationId,
          status: result.event.status,
          name: result.event.name,
          phase: 'test',
        });
      }
    }
    return result;
  }

  /** Demo der Organisation loeschen (hart, samt Testbestellungen). */
  async remove(organizationId: string, user: User): Promise<void> {
    await this.organizationsService.checkPermission(
      organizationId,
      user,
      'events',
    );
    const event = await this.eventRepository.findOne({
      where: { organizationId, isDemo: true },
    });
    if (!event) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.EVENT_NOT_FOUND,
        message: 'Es gibt keine Demo-Veranstaltung',
      });
    }
    await this.removeEvent(event);
  }

  /**
   * Eine Demo-Veranstaltung hart loeschen: Testbestellungen samt Zahlungen,
   * Bedienungen, Helferplan, Wertmarken, Karte und — wenn sonst niemand sie
   * nutzt — Tischbereich und Pfandart der Demo. Keine echte Bestellung darf
   * daran haengen; sonst bleibt die Veranstaltung stehen (sollte nie
   * vorkommen, eine Demo wird nie aktiviert).
   */
  async removeEvent(event: Event): Promise<void> {
    if (!event.isDemo) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.DEMO_EVENT_REQUIRED,
        message: 'Nur Demo-Veranstaltungen werden so gelöscht',
      });
    }
    const organizationId = event.organizationId;
    const { purge, retired } = await this.eventRepository.manager.transaction(
      async (manager) => {
        await manager.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [
          event.id,
        ]);
        const real = await manager.query<{ n: string }[]>(
          `SELECT count(*)::text AS n FROM orders WHERE event_id = $1 AND NOT is_test`,
          [event.id],
        );
        if (Number(real[0]?.n ?? 0) > 0) {
          throw new ForbiddenException({
            code: ErrorCodes.FORBIDDEN,
            reason: ErrorReasons.DEMO_EVENT_HAS_REAL_ORDERS,
            message:
              'Die Demo-Veranstaltung enthält echte Bestellungen und wird nicht gelöscht',
          });
        }
        const purgeResult = await this.testOrderCleanup.purge(
          manager,
          organizationId,
          event.id,
        );
        const retiredWaiters = await retireEventWaiters(
          manager,
          organizationId,
          event.id,
        );
        await manager.query(`DELETE FROM waiter_sessions WHERE event_id = $1`, [
          event.id,
        ]);
        await manager.query(
          `DELETE FROM shift_plans WHERE event_id = $1 AND organization_id = $2`,
          [event.id, organizationId],
        );
        await manager.query(
          `DELETE FROM token_types WHERE event_id = $1 AND organization_id = $2`,
          [event.id, organizationId],
        );
        await manager.query(
          `DELETE FROM online_order_sessions WHERE event_id = $1`,
          [event.id],
        );
        await manager.query(
          `DELETE FROM qr_codes WHERE event_id = $1 AND organization_id = $2`,
          [event.id, organizationId],
        );
        // Kategorien, Produkte, Stationen, Bestand usw. folgen per CASCADE.
        await manager.query(
          `DELETE FROM events WHERE id = $1 AND organization_id = $2 AND is_demo`,
          [event.id, organizationId],
        );
        await this.removeSharedResources(manager, organizationId, event);
        return { purge: purgeResult, retired: retiredWaiters };
      },
    );

    this.testOrderCleanup.notify(purge);
    for (const waiterId of retired.waiterIds) {
      this.gateway.notifyWaiterUpdated(organizationId, {
        waiterId,
        change: 'deactivated',
      });
    }
    this.gateway.notifyEventStatusChanged(organizationId, {
      eventId: event.id,
      organizationId,
      status: EventStatus.INACTIVE,
      name: event.name,
    });
    this.gateway.notifyTablesUpdated(organizationId);
    this.logger.log(
      `Demo event deleted in organization ${organizationId}: ${event.id} (${purge.deletedOrderIds.length} test orders)`,
    );
  }

  /** Nachtlauf: Demos nach DEMO_EVENT_RETENTION_DAYS loeschen. */
  @Cron('0 50 3 * * *', { name: 'demo-event-cleanup' })
  async job(): Promise<void> {
    const run = async () => {
      try {
        const deleted = await this.purgeExpired();
        if (deleted > 0) {
          this.logger.log(`Expired demo events deleted: ${deleted}`);
        }
      } catch (error) {
        this.logger.error(
          `Demo event cleanup failed: ${(error as Error).message}`,
        );
      }
    };
    if (this.cronLock) {
      await this.cronLock.runExclusive('demo-event-cleanup', run);
    } else {
      await run();
    }
  }

  /** Abgelaufene Demos loeschen; liefert die Zahl geloeschter. */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.retentionDays * DAY_MS);
    const expired = await this.eventRepository
      .createQueryBuilder('event')
      .where('event.isDemo = true')
      .andWhere('event.createdAt < :cutoff', { cutoff })
      .orderBy('event.createdAt', 'ASC')
      .take(200)
      .getMany();
    let deleted = 0;
    for (const event of expired) {
      try {
        await this.removeEvent(event);
        deleted += 1;
      } catch (error) {
        this.logger.warn(
          `Demo event ${event.id} not deleted: ${(error as Error).message}`,
        );
      }
    }
    return deleted;
  }

  // ------------------------------------------------------------ Anlegen

  private async generate(
    manager: EntityManager,
    organization: Organization,
    user: User,
    now: Date,
  ): Promise<DemoEventCreateResult> {
    const organizationId = organization.id;
    const settings = organization.settings ?? ({} as Organization['settings']);
    const locale = demoLocaleFor(
      settings?.locale,
      (user.preferences as { locale?: unknown } | null | undefined)?.locale,
    );
    const content = demoContent(locale);
    const timeZone = settings?.timezone || 'Europe/Berlin';
    const mode = getOperatingMode(organization);
    // Die Demo-Inhalte sind mit deutschen Saetzen (19 / 7) geschrieben;
    // andere Laender bekommen ihren Regel- bzw. ermaessigten Satz.
    const allowedRates = await this.taxRates.allowedFor(organization, now);
    const rateFor = (rate: number) => mapGermanTaxRate(rate, allowedRates);

    // Laeuft schon etwas an den Kassen, bleibt die Demo inaktiv.
    const running = await manager.getRepository(Event).count({
      where: {
        organizationId,
        status: In([EventStatus.ACTIVE, EventStatus.TEST]),
      },
    });
    const status = running > 0 ? EventStatus.INACTIVE : EventStatus.TEST;

    const today = dayBoundsInZone(now, timeZone);
    // Beginn: der Tag der ersten Beispielbestellung (kurz nach Mitternacht
    // reichen sie in den Vortag), Ende: zwei Tage nach heute. So liegen alle
    // Beispiele im Zeitraum der Veranstaltung (Dashboard „Veranstaltung“).
    const firstOrderDay = dayBoundsInZone(
      demoOrderWindow(now, today.start).from,
      timeZone,
    );
    const startDate = firstOrderDay.start;
    const endDate = shiftCalendarDaysInZone(today.start, 2, timeZone);
    const dayKeys = listEventDayKeys(startDate, endDate, timeZone);

    // Organisationsweit: Tischbereich und Pfandart.
    const area = await this.createTables(manager, organizationId, content);
    const pfand = await this.pfandType(
      manager,
      organizationId,
      content,
      await this.taxRates.defaultPfandVatRate(organization, now),
    );

    const meta: DemoEventMeta = {
      locale,
      tableAreaId: area.area.id,
      createdPfandTypeId: pfand.created ? pfand.type.id : null,
    };
    const eventSettings: EventSettings = {
      orderingMode: 'immediate',
      tables: { mode: 'predefined', areaIds: [area.area.id] },
      enableTableService: true,
      enableTakeaway: true,
      shop: {
        enabled: true,
        hoursMode: 'event',
        days: dayKeys.map((date) => ({ date, start: '10:00', end: '23:00' })),
        serviceFee: 0,
      },
      demo: meta,
    };

    const event = await manager.getRepository(Event).save(
      manager.getRepository(Event).create({
        organizationId,
        name: content.eventName,
        description: content.eventDescription,
        startDate,
        endDate,
        status,
        isDemo: true,
        billingStatus: 'none',
        settings: eventSettings,
      }),
    );

    // Karte
    const station = await manager.getRepository(ProductionStation).save(
      manager.getRepository(ProductionStation).create({
        eventId: event.id,
        name: content.stationName,
        color: '#ea580c',
        sortOrder: 0,
        isActive: true,
      }),
    );
    const categoryRepo = manager.getRepository(Category);
    const categories = new Map<string, Category>();
    for (const [index, def] of content.categories.entries()) {
      categories.set(
        def.key,
        await categoryRepo.save(
          categoryRepo.create({
            eventId: event.id,
            name: def.name,
            color: def.color,
            icon: def.icon,
            sortOrder: index,
            isActive: true,
            productionStationId: def.kitchen ? station.id : null,
          }),
        ),
      );
    }
    const productRepo = manager.getRepository(Product);
    const products = new Map<string, Product>();
    for (const [index, def] of content.products.entries()) {
      const category = categories.get(def.category)!;
      products.set(
        def.key,
        await productRepo.save(
          productRepo.create({
            eventId: event.id,
            categoryId: category.id,
            name: def.name,
            price: def.price,
            taxRate: rateFor(def.taxRate),
            icon: def.icon,
            isFavorite: def.favorite === true,
            isActive: true,
            isAvailable: true,
            trackInventory: false,
            options: { groups: def.options ?? [] },
            sortOrder: index,
            pfandTypeId: def.pfand ? pfand.type.id : null,
          }),
        ),
      );
    }

    // Wertmarken (Beispiel; bezahlt wird damit nur mit TSE bzw. ausserhalb DE).
    await manager.getRepository(TokenType).save(
      manager.getRepository(TokenType).create({
        organizationId,
        eventId: event.id,
        // Die Inhalte nennen den Wert in Euro; andere Waehrungen (CHF)
        // bekommen ihren eigenen Betrag.
        name:
          orgCurrency(organization).code === 'EUR'
            ? content.tokenName
            : content.tokenNameWithValue(
                formatMoney(content.tokenValue, orgCurrency(organization)),
              ),
        value: content.tokenValue,
        kind: 'multi_purpose',
        vatRate: null,
        allowedCategoryIds: [],
        allowedProductIds: [],
        color: '#f59e0b',
        buybackAllowed: true,
        isActive: true,
        sortOrder: 0,
      }),
    );

    // Bedienungen mit PIN
    const waiterRepo = manager.getRepository(Waiter);
    const waiters = await waiterRepo.save(
      content.waiters.map((def, index) =>
        waiterRepo.create({
          organizationId,
          eventId: event.id,
          name: def.name,
          shortName: def.shortName,
          color: WAITER_COLORS[index % WAITER_COLORS.length],
          role: def.role,
          permissions: {},
          isEmployee: false,
          isActive: true,
          createdByUserId: user.id,
        } as Partial<Waiter>),
      ),
    );
    const pins = await this.pins.generate(
      organizationId,
      waiters.map((w) => ({ ownerType: 'waiter' as const, ownerId: w.id })),
      waiterSettings(organization).pinLength,
      manager,
    );

    // Helferplan (Entwurf: nichts ist oeffentlich, bis jemand veroeffentlicht)
    const shiftCount = await this.createShiftPlan(
      manager,
      organizationId,
      event.id,
      content,
      dayKeys,
    );

    // Beispielbestellungen
    const orders = await this.createOrders(manager, {
      organization,
      event,
      content,
      products,
      categories,
      pfand: pfand.type,
      tables: area.tables,
      waiters,
      now,
      dayStart: today.start,
      mode,
    });

    return {
      event,
      created: true,
      started: status === EventStatus.TEST,
      waiters: waiters.map((w) => ({
        id: w.id,
        name: w.name,
        shortName: w.shortName,
        role: w.role,
        pin: pins.get(w.id)!,
      })),
      counts: {
        categories: categories.size,
        products: products.size,
        tables: area.tables.length,
        orders,
        shifts: shiftCount,
      },
    };
  }

  private async createTables(
    manager: EntityManager,
    organizationId: string,
    content: DemoContent,
  ): Promise<{ area: TableArea; tables: DiningTable[] }> {
    const areaRepo = manager.getRepository(TableArea);
    const tableRepo = manager.getRepository(DiningTable);

    // Name und Tischnummern sind je Organisation eindeutig.
    const areaNames = new Set(
      (
        await manager.query<{ name: string }[]>(
          `SELECT lower(name) AS name FROM table_areas
            WHERE organization_id = $1 AND deleted_at IS NULL`,
          [organizationId],
        )
      ).map((r) => r.name),
    );
    let areaName = content.areaName;
    for (let n = 2; areaNames.has(areaName.toLowerCase()); n += 1) {
      areaName = `${content.areaName} ${n}`;
    }
    const labels = new Set(
      (
        await manager.query<{ label: string }[]>(
          `SELECT upper(label) AS label FROM dining_tables
            WHERE organization_id = $1 AND deleted_at IS NULL`,
          [organizationId],
        )
      ).map((r) => r.label),
    );
    const candidates = [
      ...content.tableLabelPrefixes,
      ...Array.from({ length: 20 }, (_, i) => `D${i + 2}-`),
    ];
    const prefix =
      candidates.find((p) =>
        Array.from({ length: content.tableCount }, (_, i) =>
          `${p}${i + 1}`.toUpperCase(),
        ).every((label) => !labels.has(label)),
      ) ?? `X${Date.now().toString(36).slice(-4)}-`;

    const area = await areaRepo.save(
      areaRepo.create({
        organizationId,
        name: areaName.slice(0, 60),
        sortOrder: 99,
        width: 1200,
        height: 800,
        gridSize: 20,
        decor: [
          {
            id: 'demo-bar',
            type: 'bar',
            x: 80,
            y: 640,
            width: 420,
            height: 80,
            rotation: 0,
            label: content.categories[1].name,
          },
          {
            id: 'demo-stage',
            type: 'stage',
            x: 700,
            y: 640,
            width: 420,
            height: 100,
            rotation: 0,
            label: content.areaName.replace(/\s*\(.*\)$/, ''),
          },
        ],
        outline: null,
      } as Partial<TableArea>),
    );
    const perRow = 5;
    const tables = await tableRepo.save(
      Array.from({ length: content.tableCount }, (_, i) => {
        const round = i % 4 === 3;
        return tableRepo.create({
          organizationId,
          areaId: area.id,
          label: `${prefix}${i + 1}`.slice(0, 20),
          seats: round ? 6 : 8,
          shape: round ? 'round' : 'rect',
          x: 80 + (i % perRow) * 220,
          y: 100 + Math.floor(i / perRow) * 240,
          width: round ? 100 : 140,
          height: round ? 100 : 80,
          rotation: 0,
          sortOrder: i,
          isActive: true,
        } as Partial<DiningTable>);
      }),
    );
    return { area, tables };
  }

  /** Becherpfand: eine vorhandene Pfandart gleichen Betrags mitbenutzen. */
  private async pfandType(
    manager: EntityManager,
    organizationId: string,
    content: DemoContent,
    vatRate: number,
  ): Promise<{ type: PfandType; created: boolean }> {
    const repo = manager.getRepository(PfandType);
    const existing = (
      await repo.find({
        where: { organizationId, isActive: true },
        order: { sortOrder: 'ASC', createdAt: 'ASC' },
      })
    ).find((p) => Number(p.amount) === content.pfandAmount);
    if (existing) return { type: existing, created: false };
    const type = await repo.save(
      repo.create({
        organizationId,
        name: content.pfandName,
        amount: content.pfandAmount,
        vatRate,
        isActive: true,
        sortOrder: 99,
      }),
    );
    return { type, created: true };
  }

  private async createShiftPlan(
    manager: EntityManager,
    organizationId: string,
    eventId: string,
    content: DemoContent,
    dayKeys: string[],
  ): Promise<number> {
    const planRepo = manager.getRepository(ShiftPlan);
    const jobRepo = manager.getRepository(ShiftJob);
    const shiftRepo = manager.getRepository(Shift);
    const plan = await planRepo.save(
      planRepo.create({
        organizationId,
        eventId,
        name: content.shiftPlanName,
        description: content.shiftPlanDescription,
        // Global eindeutig und nicht zu erraten.
        publicSlug: `demo-${eventId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`,
        status: ShiftPlanStatus.DRAFT,
        settings: {
          requireApproval: false,
          allowMultipleShifts: true,
          reminderDaysBefore: 1,
        },
      }),
    );
    let shifts = 0;
    for (const [index, def] of content.shiftJobs.entries()) {
      const job = await jobRepo.save(
        jobRepo.create({
          shiftPlanId: plan.id,
          name: def.name,
          color: def.color,
          sortOrder: index,
          requiredWorkers: def.requiredWorkers,
        }),
      );
      await shiftRepo.save(
        def.shifts.map((s) =>
          shiftRepo.create({
            shiftJobId: job.id,
            date: dayKeys[
              Math.min(s.day, dayKeys.length - 1)
            ] as unknown as Date,
            startTime: s.start,
            endTime: s.end,
            requiredWorkers: def.requiredWorkers,
          }),
        ),
      );
      shifts += def.shifts.length;
    }
    return shifts;
  }

  private async createOrders(
    manager: EntityManager,
    input: {
      organization: Organization;
      event: Event;
      content: DemoContent;
      products: Map<string, Product>;
      categories: Map<string, Category>;
      pfand: PfandType;
      tables: DiningTable[];
      waiters: Waiter[];
      now: Date;
      dayStart: Date;
      mode: ReturnType<typeof getOperatingMode>;
    },
  ): Promise<number> {
    const { organization, event, content, products, mode } = input;
    const ordersOnly = mode === 'orders_only';
    const vatExempt = organization.settings?.vatExempt;
    // Laenderregeln (CH: Pfand ohne MWST) und 5-Rappen-Rundung wie an der
    // Kasse (Design §3, §4a).
    const rules = vatRulesFor(organization.country);
    const currency = orgCurrency(organization);
    const plans = planDemoOrders({
      now: input.now,
      dayStart: input.dayStart,
      mode,
      tableCount: input.tables.length,
      waiterCount: input.waiters.length,
      customerCount: content.customerNames.length,
    });
    const categoryById = new Map(
      [...input.categories.values()].map((c) => [c.id, c]),
    );

    // Wie saveOrderWithNumbers: Nummernvergabe unter der Sperre der
    // Organisation (bis zum Ende dieser Transaktion).
    await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
      ORDER_NUMBER_LOCK_NAMESPACE,
      organization.id,
    ]);

    const orderRepo = manager.getRepository(Order);
    const itemRepo = manager.getRepository(OrderItem);
    const paymentRepo = manager.getRepository(Payment);

    for (const plan of plans) {
      const at = plan.at;
      const fulfillment =
        plan.channel === 'table'
          ? OrderFulfillmentType.TABLE_SERVICE
          : OrderFulfillmentType.COUNTER_PICKUP;
      const chargePfand =
        !ordersOnly &&
        isPfandChargedForFulfillment(fulfillment, organization.settings);
      const table =
        plan.tableIndex !== null ? input.tables[plan.tableIndex] : null;
      const waiter =
        plan.waiterIndex !== null ? input.waiters[plan.waiterIndex] : null;
      const paid = plan.payment !== null;

      const items: OrderItem[] = plan.lines.map((line, index) => {
        const product = products.get(line.productKey)!;
        const category = categoryById.get(product.categoryId)!;
        const groups = product.options?.groups ?? [];
        const selected = line.options
          .filter((o) => groups[o.group]?.options[o.option])
          .map((o) => {
            const group = groups[o.group];
            const option = group.options[o.option];
            return {
              group: group.name,
              option: option.name,
              priceModifier: Number(option.priceModifier) || 0,
            };
          });
        const optionsPrice = round2(
          selected.reduce((sum, s) => sum + s.priceModifier, 0),
        );
        const unitPrice = Number(product.price);
        const kitchen = DEMO_KITCHEN_PRODUCTS.has(line.productKey);
        const stationId = kitchen
          ? (product.productionStationId ?? category.productionStationId)
          : null;
        const open = plan.kitchenOpen && kitchen;
        const deposit =
          chargePfand && product.pfandTypeId ? Number(input.pfand.amount) : 0;
        // Offen bleibt nur, was in der Kueche liegt; Getraenke gibt die
        // Theke gleich mit.
        const status = open
          ? OrderItemStatus.PENDING
          : OrderItemStatus.DELIVERED;
        const doneAt = new Date(at.getTime() + 6 * 60_000);
        return itemRepo.create({
          productId: product.id,
          categoryId: category.id,
          productName: product.name,
          categoryName: category.name,
          quantity: line.quantity,
          unitPrice,
          optionsPrice,
          taxRate: Number(product.taxRate),
          totalPrice: round2((unitPrice + optionsPrice) * line.quantity),
          options: { selected },
          status,
          paidQuantity: paid ? line.quantity : 0,
          readyAt: status === OrderItemStatus.DELIVERED ? doneAt : null,
          deliveredAt: status === OrderItemStatus.DELIVERED ? doneAt : null,
          sortOrder: index,
          productionStationId: stationId,
          pfandTypeId: deposit > 0 ? input.pfand.id : null,
          depositAmount: deposit,
          depositTaxRate: deposit > 0 ? pfandVatRate(input.pfand, rules) : null,
          isRefill: false,
          addedByWaiterId: waiter?.id ?? null,
          createdAt: at,
          updatedAt: at,
        } as Partial<OrderItem>);
      });

      const subtotal = round2(
        items.reduce((s, i) => s + Number(i.totalPrice), 0),
      );
      const pfandTotal = round2(
        items.reduce((s, i) => s + Number(i.depositAmount) * i.quantity, 0),
      );
      const totals = orderRepo.create({
        subtotal,
        discountAmount: 0,
        pfandTotal,
        serviceFee: 0,
        tipAmount: 0,
      } as Partial<Order>);
      applyOrderRounding(totals, currency);
      const total = Number(totals.total);
      const roundingAmount = Number(totals.roundingAmount);
      const taxTotal = orderTaxTotal(
        items,
        0,
        vatExempt,
        rules,
        null,
        roundingAmount,
      );
      const allDelivered = items.every(
        (i) => i.status === OrderItemStatus.DELIVERED,
      );
      // Ohne Zahlung schliesst nur „Nur Bons“ am Tresen ab (wie an der Kasse).
      const completed =
        allDelivered && (paid || (ordersOnly && plan.channel === 'counter'));
      const status = completed
        ? OrderStatus.COMPLETED
        : orderStatusFromItems(items, OrderStatus.OPEN);
      const completedAt = completed
        ? new Date(at.getTime() + 7 * 60_000)
        : null;

      const numbers = await allocateOrderNumbers(manager, {
        organizationId: organization.id,
        eventId: event.id,
        now: at,
      });
      const order = await orderRepo.save(
        orderRepo.create({
          organizationId: organization.id,
          eventId: event.id,
          ...numbers,
          isTest: true,
          tableNumber: table?.label ?? null,
          tableId: table?.id ?? null,
          customerName:
            plan.customerIndex !== null
              ? content.customerNames[plan.customerIndex]
              : null,
          status,
          paymentStatus: paid ? PaymentStatus.PAID : PaymentStatus.UNPAID,
          source: OrderSource.POS,
          subtotal,
          taxTotal,
          roundingAmount,
          total,
          paidAmount: paid ? total : 0,
          tipAmount: 0,
          serviceFee: 0,
          discountAmount: 0,
          refundedAmount: 0,
          pfandTotal,
          fulfillmentType: fulfillment,
          readyAt: completedAt,
          completedAt,
          createdByWaiterId: waiter?.id ?? null,
          waiterId: waiter?.id ?? null,
          createdAt: at,
          updatedAt: completedAt ?? at,
        } as Partial<Order>),
      );
      await itemRepo.save(
        items.map((i) => Object.assign(i, { orderId: order.id })),
      );
      if (plan.payment) {
        await paymentRepo.save(
          paymentRepo.create({
            orderId: order.id,
            amount: total,
            paymentMethod:
              plan.payment === 'test_card'
                ? PaymentMethod.TEST_CARD
                : PaymentMethod.TEST_CASH,
            paymentProvider: 'TEST',
            status: PaymentTransactionStatus.CAPTURED,
            metadata: { demo: true },
            processedByWaiterId: waiter?.id ?? null,
            tipAmount: 0,
            tokenAmount: 0,
            tokenLines: [],
            createdAt: new Date(at.getTime() + 60_000),
            updatedAt: new Date(at.getTime() + 60_000),
          } as unknown as Partial<Payment>),
        );
      }
    }
    return plans.length;
  }

  private async countContent(
    manager: EntityManager,
    eventId: string,
  ): Promise<DemoEventCreateResult['counts']> {
    const rows = await manager.query<
      {
        categories: string;
        products: string;
        orders: string;
        shifts: string;
      }[]
    >(
      `SELECT
         (SELECT count(*) FROM categories WHERE event_id = $1)::text AS categories,
         (SELECT count(*) FROM products WHERE event_id = $1 AND deleted_at IS NULL)::text AS products,
         (SELECT count(*) FROM orders WHERE event_id = $1)::text AS orders,
         (SELECT count(*) FROM shifts s JOIN shift_jobs j ON j.id = s.shift_job_id
            JOIN shift_plans p ON p.id = j.shift_plan_id WHERE p.event_id = $1)::text AS shifts`,
      [eventId],
    );
    const event = await manager.getRepository(Event).findOne({
      where: { id: eventId },
      select: { id: true, settings: true },
    });
    const areaId = (event?.settings?.demo as DemoEventMeta | undefined)
      ?.tableAreaId;
    const tables = areaId
      ? await manager.getRepository(DiningTable).count({ where: { areaId } })
      : 0;
    const row = rows[0];
    return {
      categories: Number(row?.categories ?? 0),
      products: Number(row?.products ?? 0),
      tables,
      orders: Number(row?.orders ?? 0),
      shifts: Number(row?.shifts ?? 0),
    };
  }

  /**
   * Tischbereich und Pfandart der Demo gehoeren der Organisation. Geloescht
   * wird nur, was niemand sonst nutzt: kein anderes Fest hat den Bereich
   * ausgewaehlt bzw. keine Karte die Pfandart (etwa nach „als Vorlage
   * nutzen“). Sonst bleiben sie stehen — dann sind sie dort im Einsatz.
   */
  private async removeSharedResources(
    manager: EntityManager,
    organizationId: string,
    event: Event,
  ): Promise<void> {
    const meta = event.settings?.demo as DemoEventMeta | undefined;
    if (meta?.tableAreaId) {
      const used = await manager.query<{ id: string }[]>(
        `SELECT e.id FROM events e
          WHERE e.organization_id = $1 AND e.deleted_at IS NULL
            AND e.settings -> 'tables' -> 'areaIds' ? $2
          LIMIT 1`,
        [organizationId, meta.tableAreaId],
      );
      if (!used.length) {
        // Tische folgen per CASCADE; Bestellungen behalten die Tischnummer.
        await manager.query(
          `DELETE FROM table_areas WHERE id = $1 AND organization_id = $2`,
          [meta.tableAreaId, organizationId],
        );
      }
    }
    if (meta?.createdPfandTypeId) {
      const used = await manager.query<{ id: string }[]>(
        `SELECT p.id FROM products p
          WHERE p.pfand_type_id = $1 AND p.deleted_at IS NULL
          LIMIT 1`,
        [meta.createdPfandTypeId],
      );
      if (!used.length) {
        await manager.query(
          `DELETE FROM pfand_types WHERE id = $1 AND organization_id = $2`,
          [meta.createdPfandTypeId, organizationId],
        );
      }
    }
  }

  /**
   * Laeuft gerade eine echte Veranstaltung im Verkaufsfenster? Dann startet
   * die Demo nicht — sie wuerde das Fest von allen Kassen nehmen.
   */
  async assertNoRealSalesRunning(
    organizationId: string,
    demoEventId: string,
  ): Promise<void> {
    const active = await this.eventRepository.find({
      where: { organizationId, status: EventStatus.ACTIVE, isDemo: false },
    });
    for (const event of active) {
      if (event.id === demoEventId) continue;
      const phase = this.eventPhase
        ? (await this.eventPhase.resolve(event)).phase
        : 'active';
      if (phase === 'active') {
        throw new ForbiddenException({
          code: ErrorCodes.FORBIDDEN,
          reason: ErrorReasons.DEMO_EVENT_REAL_SALES_RUNNING,
          message: `„${event.name}“ verkauft gerade. Die Demo kannst du starten, wenn die Veranstaltung vorbei ist.`,
          params: { eventName: event.name },
        });
      }
    }
  }
}
