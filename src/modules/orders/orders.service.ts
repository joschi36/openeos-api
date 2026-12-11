import {
  orderProductWhere,
  priceSelectedOptions,
} from '../products/product-option-pricing';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Logger,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  Order,
  OrderItem,
  Product,
  User,
  UserOrganization,
  StockMovement,
  Event,
  ProductionStation,
  Organization,
} from '../../database/entities';
import {
  isPfandChargedForFulfillment,
  pfandVatRate,
} from '../../common/utils/pfand-policy';
import {
  OrderStatus,
  PaymentStatus,
  OrderSource,
  OrderFulfillmentType,
  type OrderMetadata,
} from '../../database/entities/order.entity';
import { OrderItemStatus } from '../../database/entities/order-item.entity';
import { StockMovementType } from '../../database/entities/stock-movement.entity';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import { EventPhaseService } from '../events/event-phase.service';
import {
  PaginatedResult,
  createPaginatedResult,
} from '../../common/dto/pagination.dto';
import {
  CreateOrderDto,
  UpdateOrderDto,
  AddOrderItemDto,
  UpdateOrderItemDto,
  QueryOrdersDto,
  CancelOrderDto,
  ResolveOrderReviewDto,
  SelectedOptionDto,
} from './dto';
import { TseSigningService } from '../tse/tse-signing.service';
import { OrderPrintService } from '../print-jobs/order-print.service';
import { PrintJobsService } from '../print-jobs/print-jobs.service';
import { orderStaffPayload, personName } from '../print-jobs/order-staff';
import { Refund } from '../../database/entities/refund.entity';
import {
  ORDER_DISPLAY_STATUSES,
  displayStatusOf,
  serviceFeeOf,
} from '../refunds/refund-calc';
import {
  applyHistoryFilters,
  parseList,
} from '../refunds/order-history.service';
import { HISTORY_PAYMENT_FILTERS } from '../refunds/dto/refund.dto';
import { orderTaxTotal } from '../print-jobs/receipt-tax.util';
import { assertFieldsOnStep, orgCurrency } from '../../common/currency';
import { applyOrderRounding } from './order-totals';
import {
  DE_VAT_RULES,
  vatRulesFor,
  type CountryVatRules,
} from '../../common/vat/country-vat-rules';
import { GatewayService } from '../gateway/gateway.service';
import { endOfDay, startOfDay } from '../../common/utils/date-range.util';
import { saveOrderWithNumbers } from './order-numbering';
import { orderStatusFromItems } from './order-status';
import { workflowDoneForClose } from './close-without-payment';
import { assertMayManageOrders } from './order-permissions';
import { OrderEvent } from '../../database/entities/order-event.entity';
import {
  AdminAction,
  AdminAuditLog,
  SYSTEM_AUDIT_IP,
} from '../../database/entities/admin-audit-log.entity';
import {
  OPERATING_MODE_SELECT,
  assertOrderOnlyCompletable,
  handOverOnCompletion,
  assertPaymentsAllowed,
  isOrdersOnly,
  shouldAutoCompleteOrderOnly,
} from '../../common/utils/operating-mode.util';

export { orderStatusFromItems } from './order-status';

export interface OrderStats {
  count: number;
  revenue: number;
  avgReceipt: number;
  pfand: number;
  /** Davon zur Pruefung markiert (`metadata.reviewRequired`, Design §3). */
  reviewRequired: number;
}

/** `orders.metadata @> …`: zur Pruefung markiert. */
const REVIEW_REQUIRED_JSON = JSON.stringify({ reviewRequired: true });

export interface DeliverItemsResult {
  /** Von `ready` auf `delivered` gesetzte Positionen. */
  delivered: { id: string; orderId: string; productName: string }[];
  /** Waren schon serviert — kein Fehler (zwei Kassen gleichzeitig). */
  skipped: string[];
  orders: { id: string; status: OrderStatus }[];
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepository: Repository<OrderItem>,
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
    @InjectRepository(UserOrganization)
    private readonly userOrganizationRepository: Repository<UserOrganization>,
    @InjectRepository(StockMovement)
    private readonly stockMovementRepository: Repository<StockMovement>,
    @InjectRepository(Event)
    private readonly eventRepository: Repository<Event>,
    @InjectRepository(ProductionStation)
    private readonly productionStationRepository: Repository<ProductionStation>,
    private readonly orderPrintService: OrderPrintService,
    private readonly printJobsService: PrintJobsService,
    @Inject(forwardRef(() => GatewayService))
    private readonly gatewayService: GatewayService,
    private readonly configService: ConfigService,
    @Optional()
    private readonly tseSigning?: TseSigningService,
    // Optional mit Rueckfall fuer von Hand gebaute Tests (Standardwerte).
    @Optional()
    private readonly eventPhaseService?: EventPhaseService,
  ) {}

  private get eventPhase(): EventPhaseService {
    return (
      this.eventPhaseService ??
      EventPhaseService.standalone(
        this.organizationRepository,
        this.orderRepository,
        this.configService,
      )
    );
  }

  async create(
    organizationId: string,
    createDto: CreateOrderDto,
    user: User,
  ): Promise<Order> {
    await this.checkMembership(organizationId, user.id);
    await this.assertInputsOnStep(organizationId, createDto);

    // Validate event if provided
    let plannedTest = false;
    if (createDto.eventId) {
      const event = await this.eventRepository.findOne({
        where: { id: createDto.eventId, organizationId },
      });

      if (!event) {
        throw new NotFoundException({
          code: ErrorCodes.NOT_FOUND,
          reason: ErrorReasons.EVENT_NOT_FOUND,
          message: 'Event nicht gefunden',
        });
      }

      // Phase der Veranstaltung (inaktiv/beendet: keine neue Bestellung;
      // Testmodus und „Geplant“: Testbestellung mit Deckel).
      plannedTest = (await this.eventPhase.prepareOrder(event, 'admin'))
        .plannedTest;
    }

    // Order number and daily number are allocated together with the insert.
    const order = await saveOrderWithNumbers(
      this.orderRepository,
      { organizationId, eventId: createDto.eventId || null, plannedTest },
      {
        tableNumber: createDto.tableNumber || null,
        customerName: createDto.customerName || null,
        customerPhone: createDto.customerPhone || null,
        notes: createDto.notes || null,
        priority: createDto.priority || undefined,
        source: createDto.source || OrderSource.POS,
        fulfillmentType:
          createDto.fulfillmentType || OrderFulfillmentType.COUNTER_PICKUP,
        discountAmount: createDto.discountAmount || 0,
        discountReason: createDto.discountReason || null,
        createdByUserId: user.id,
        status: OrderStatus.OPEN,
        paymentStatus: PaymentStatus.UNPAID,
      },
    );

    // Add items if provided
    if (createDto.items && createDto.items.length > 0) {
      const chargePfand = await this.shouldChargePfand(order);
      const pfandRules = chargePfand
        ? await this.vatRulesOf(order.organizationId)
        : DE_VAT_RULES;
      for (const itemDto of createDto.items) {
        await this.addItemToOrder(
          order,
          itemDto,
          user,
          chargePfand,
          pfandRules,
        );
      }

      // Recalculate totals
      await this.recalculateOrderTotals(order.id);
    }

    // „Nur Bons“: wie an der Kasse — Theken-/Abholbestellungen ohne
    // Stationsarbeit sind mit dem Anlegen ausgegeben und abgeschlossen,
    // alles andere schliesst die Ausgabe bzw. „Abschließen“.
    if (isOrdersOnly(await this.modeOrganization(organizationId))) {
      await this.autoCompleteOrderOnly(order.id, order.fulfillmentType);
    }

    this.logger.log(`Order created: ${order.orderNumber} (${order.id})`);

    // Cloud-TSE: Bestellung ohne Zahlung als Bestellvorgang (Bestellung-V1),
    // vor dem Kuechenbon („keine Kuechenbons ohne TSE-Spur“). Wirft nie,
    // begrenzt durch das Zeitbudget; ohne aktive TSE passiert nichts.
    const orderTse =
      (await this.tseSigning?.signOrderCreated(order.id, {
        userId: user.id,
      })) ?? null;

    // Trigger auto-printing asynchronously
    const createdOrder = await this.findOne(organizationId, order.id, user);
    this.orderPrintService
      .handleOrderCreated(organizationId, {
        order: createdOrder,
        orderId: createdOrder.id,
        orderNumber: createdOrder.orderNumber,
        tableNumber: createdOrder.tableNumber,
        total: createdOrder.total,
        source: createdOrder.source,
        // Ohne Signatur: Kuechenbon mit Ausfallvermerk.
        tse: orderTse,
      })
      .catch((error: Error) => {
        this.logger.error(
          `Failed to trigger auto-printing for order ${order.id}: ${error.message}`,
        );
      });

    // Print station tickets for new order items
    if (createdOrder.items && createdOrder.items.length > 0) {
      const itemsByStation = new Map<
        string | null,
        typeof createdOrder.items
      >();
      for (const item of createdOrder.items) {
        const key = item.productionStationId || null;
        if (!itemsByStation.has(key)) itemsByStation.set(key, []);
        itemsByStation.get(key)!.push(item);
      }

      for (const [stationId, items] of itemsByStation) {
        if (stationId) {
          const station = await this.productionStationRepository.findOne({
            where: { id: stationId },
          });
          if (station && station.printerId) {
            // Bewusst ohne await: der Stationsdruck faengt seine Fehler selbst
            // ab und soll das Anlegen der Bestellung nicht aufhalten.
            void this.printToStation(
              organizationId,
              station,
              createdOrder,
              items,
            );
          }
        }
      }
    }

    return createdOrder;
  }

  async findAll(
    organizationId: string,
    user: User,
    query: QueryOrdersDto,
  ): Promise<PaginatedResult<Order>> {
    await this.checkMembership(organizationId, user.id);

    const { page = 1, limit = 50 } = query;
    const skip = (page - 1) * limit;

    const queryBuilder = this.orderRepository
      .createQueryBuilder('ord')
      .where('ord.organizationId = :organizationId', { organizationId });

    // Surface "who created it" without leaking sensitive user columns
    // (the User entity has no @Exclude on passwordHash, so never use
    // leftJoinAndSelect here — select only the display fields explicitly).
    queryBuilder
      .leftJoin('ord.createdByUser', 'creator')
      .addSelect(['creator.id', 'creator.firstName', 'creator.lastName'])
      .leftJoin('ord.createdByDevice', 'creatorDevice')
      .addSelect(['creatorDevice.id', 'creatorDevice.name']);

    this.applyOrderFilters(queryBuilder, 'ord', query);

    if (query.includeItems) {
      queryBuilder.leftJoinAndSelect('ord.items', 'items');
    }

    queryBuilder.orderBy('ord.createdAt', 'DESC').skip(skip).take(limit);

    const [items, total] = await queryBuilder.getManyAndCount();

    // Ein Status je Bestellung und die Zahlarten, gleich wie in der Kasse.
    const methods = items.length
      ? await this.orderRepository.manager.query<
          { order_id: string; methods: string[] }[]
        >(
          `SELECT order_id, array_agg(DISTINCT payment_method::text) AS methods
           FROM payments
           WHERE order_id = ANY($1::uuid[]) AND status IN ('captured', 'refunded')
           GROUP BY order_id`,
          [items.map((o) => o.id)],
        )
      : [];
    const methodsOf = new Map(methods.map((m) => [m.order_id, m.methods]));
    // Bedienung je Bestellung: verantwortlich (Tisch), sonst aufnehmend.
    const waiterIds = [
      ...new Set(
        items
          .map((o) => o.waiterId ?? o.createdByWaiterId)
          .filter((id): id is string => !!id),
      ),
    ];
    const waiters = waiterIds.length
      ? await this.orderRepository.manager.query<
          {
            id: string;
            name: string;
            short_name: string | null;
            color: string | null;
          }[]
        >(
          `SELECT id, name, short_name, color FROM waiters
            WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
          [organizationId, waiterIds],
        )
      : [];
    const waiterOf = new Map(
      waiters.map((w) => [
        w.id,
        { id: w.id, name: w.name, shortName: w.short_name, color: w.color },
      ]),
    );
    const orderOnly =
      items.length > 0 &&
      isOrdersOnly(await this.modeOrganization(organizationId));
    const withStatus = items.map((order) =>
      Object.assign(order, {
        displayStatus: displayStatusOf(order, { orderOnly }),
        paymentMethods: methodsOf.get(order.id) ?? [],
        waiter:
          waiterOf.get(order.waiterId ?? order.createdByWaiterId ?? '') ?? null,
      }),
    );
    return createPaginatedResult(withStatus, total, page, limit);
  }

  /**
   * Aggregate order stats (count/revenue/avgReceipt/pfand) over ALL orders
   * matching the given filters — no pagination. Mirrors the same money
   * semantics as the (soon to be removed) client-side summary in
   * orders-list.tsx: cancelled orders count toward `count` but are excluded
   * from every money sum, so `avgReceipt` divides by the non-cancelled count.
   */
  async getStats(
    organizationId: string,
    user: User,
    query: QueryOrdersDto,
  ): Promise<OrderStats> {
    await this.checkMembership(organizationId, user.id);

    const queryBuilder = this.orderRepository
      .createQueryBuilder('ord')
      .where('ord.organizationId = :organizationId', { organizationId });

    this.applyOrderFilters(queryBuilder, 'ord', query);

    const raw = await queryBuilder
      .select('COUNT(ord.id)', 'count')
      .addSelect(
        `COUNT(CASE WHEN ord.status != :cancelledStatus THEN ord.id END)`,
        'countedCount',
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN ord.status != :cancelledStatus THEN ord.total ELSE 0 END), 0)`,
        'revenue',
      )
      .addSelect(
        `COALESCE(SUM(CASE WHEN ord.status != :cancelledStatus THEN ord.pfandTotal ELSE 0 END), 0)`,
        'pfand',
      )
      .addSelect(
        `COUNT(CASE WHEN ord.metadata @> CAST(:reviewRequiredJson AS jsonb) THEN ord.id END)`,
        'reviewRequired',
      )
      .setParameter('cancelledStatus', OrderStatus.CANCELLED)
      .setParameter('reviewRequiredJson', REVIEW_REQUIRED_JSON)
      .getRawOne<{
        count: string;
        countedCount: string;
        revenue: string;
        pfand: string;
        reviewRequired: string;
      }>();

    // Kulanz-Erstattungen (ohne Storno) mindern den Umsatz; Storno-
    // Erstattungen stecken schon in der gesunkenen Bestellsumme.
    const refundQb = this.orderRepository
      .createQueryBuilder('ord')
      .innerJoin(Refund, 'rf', 'rf.orderId = ord.id')
      .where('ord.organizationId = :organizationId', { organizationId });
    this.applyOrderFilters(refundQb, 'ord', query);
    const refundRaw = await refundQb
      .andWhere('ord.status != :cancelledStatus', {
        cancelledStatus: OrderStatus.CANCELLED,
      })
      .andWhere(`rf.kind = 'refund'`)
      .select('COALESCE(SUM(rf.amount), 0)', 'amount')
      .addSelect('COALESCE(SUM(rf.pfandAmount), 0)', 'pfand')
      .getRawOne<{ amount: string; pfand: string }>();

    const count = Number(raw?.count || 0);
    const countedCount = Number(raw?.countedCount || 0);
    const revenue = Number(raw?.revenue || 0) + Number(refundRaw?.amount || 0);
    const pfand = Number(raw?.pfand || 0) + Number(refundRaw?.pfand || 0);

    return {
      count,
      revenue,
      avgReceipt: countedCount > 0 ? revenue / countedCount : 0,
      pfand,
      reviewRequired: Number(raw?.reviewRequired || 0),
    };
  }

  /**
   * Pruefung einer markierten Bestellung erledigen (schon belastete Karte
   * mit abweichendem Betrag, Design §3): `metadata.reviewRequired` faellt
   * weg, `totalMismatch` bleibt, dazu `reviewResolvedAt`/`reviewResolvedBy`
   * (und die Notiz). Steht im Verlauf der Bestellung (`review_resolved`)
   * und im Protokoll. Recht „Bestellungen“ oder Admin. Nicht (mehr)
   * markiert: nichts zu tun.
   */
  async resolveReview(
    organizationId: string,
    orderId: string,
    user: User,
    dto: ResolveOrderReviewDto = {},
    meta: { ipAddress?: string | null; userAgent?: string | null } = {},
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);
    assertMayManageOrders(user, membership);

    const order = await this.orderRepository.findOne({
      where: { id: orderId, organizationId },
    });
    if (!order) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_NOT_FOUND,
        message: 'Bestellung nicht gefunden',
      });
    }
    if (order.metadata?.reviewRequired !== true) {
      return this.findOne(organizationId, orderId, user);
    }

    const note = dto.note?.trim() || null;
    const actorName = personName(user) || user.email || null;
    const resolved = await this.orderRepository.manager.transaction(
      async (manager) => {
        // Unter Zeilensperre neu lesen: eine Kassierung, die die Bestellung
        // gerade (erneut) markiert, sperrt dieselbe Zeile — ihre Markierung
        // wird nicht mit dem alten Stand ueberschrieben.
        const locked = await manager.findOne(Order, {
          where: { id: orderId, organizationId },
          lock: { mode: 'pessimistic_write' },
        });
        if (locked?.metadata?.reviewRequired !== true) return false;
        const totalMismatch = locked.metadata.totalMismatch ?? null;
        const metadata: OrderMetadata = {
          ...locked.metadata,
          reviewRequired: false,
          reviewResolvedAt: new Date().toISOString(),
          reviewResolvedBy: user.id,
          ...(note ? { reviewNote: note } : {}),
        };
        await manager.update(Order, { id: orderId, organizationId }, {
          metadata,
        } as QueryDeepPartialEntity<Order>);
        const events = manager.getRepository(OrderEvent);
        await events.save(
          events.create({
            organizationId,
            orderId,
            type: 'review_resolved',
            deviceId: null,
            userId: user.id,
            waiterId: null,
            actorName,
            data: { totalMismatch, note },
          }),
        );
        const audit = manager.getRepository(AdminAuditLog);
        await audit.save(
          audit.create({
            adminUserId: user.id,
            organizationId,
            action: AdminAction.PAYMENT_REVIEW_RESOLVED,
            resourceType: 'order',
            resourceId: orderId,
            details: { orderNumber: order.orderNumber, totalMismatch },
            reason: note,
            ipAddress: (meta.ipAddress || SYSTEM_AUDIT_IP).slice(0, 45),
            userAgent: meta.userAgent?.slice(0, 500) ?? null,
          }),
        );
        return true;
      },
    );
    if (!resolved) return this.findOne(organizationId, orderId, user);

    this.gatewayService.notifyOrderUpdated(
      organizationId,
      order.eventId,
      orderId,
      { reviewRequired: false },
    );
    return this.findOne(organizationId, orderId, user);
  }

  async findOne(
    organizationId: string,
    orderId: string,
    user: User,
  ): Promise<Order> {
    await this.checkMembership(organizationId, user.id);

    const order = await this.orderRepository.findOne({
      where: { id: orderId, organizationId },
      relations: ['items', 'items.product', 'createdByUser', 'event'],
    });

    if (!order) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_NOT_FOUND,
        message: 'Bestellung nicht gefunden',
      });
    }

    return order;
  }

  async update(
    organizationId: string,
    orderId: string,
    updateDto: UpdateOrderDto,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    this.assertMayEditOrder(user, membership, order);

    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.CANCELLED
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_EDITABLE,
        message:
          'Abgeschlossene oder stornierte Bestellungen können nicht bearbeitet werden',
      });
    }

    // „Nur Bons“: kein Trinkgeld (gehoert zur Zahlung).
    if (Number(updateDto.tipAmount || 0) > 0) {
      assertPaymentsAllowed(await this.modeOrganization(organizationId));
    }
    await this.assertInputsOnStep(organizationId, updateDto);

    Object.assign(order, updateDto);
    await this.orderRepository.save(order);

    // Recalculate totals if discount changed
    if (
      updateDto.discountAmount !== undefined ||
      updateDto.tipAmount !== undefined
    ) {
      await this.recalculateOrderTotals(order.id);
    }

    this.logger.log(`Order updated: ${order.orderNumber} (${order.id})`);

    return this.findOne(organizationId, orderId, user);
  }

  async remove(
    organizationId: string,
    orderId: string,
    user: User,
  ): Promise<void> {
    const membership = await this.checkMembership(organizationId, user.id);
    assertMayManageOrders(user, membership);

    const order = await this.findOne(organizationId, orderId, user);

    if (order.paymentStatus !== PaymentStatus.UNPAID) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_PAID_CANNOT_DELETE,
        message: 'Bezahlte Bestellungen können nicht gelöscht werden',
      });
    }

    // Restore stock for all items
    for (const item of order.items) {
      await this.restoreStockForItem(item, user.id);
    }

    await this.orderRepository.softRemove(order);
    this.logger.log(`Order deleted: ${order.orderNumber} (${order.id})`);
  }

  // Order Items

  async addItem(
    organizationId: string,
    orderId: string,
    itemDto: AddOrderItemDto,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    this.assertMayEditOrder(user, membership, order);

    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.CANCELLED
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_EDITABLE,
        message:
          'Abgeschlossene oder stornierte Bestellungen können nicht bearbeitet werden',
      });
    }

    // Nach dem Ende der Veranstaltung nichts mehr nachbuchen; Kassieren und
    // Erstatten der offenen Bestellung gehen weiter.
    if (order.eventId) {
      const event = await this.eventRepository.findOne({
        where: { id: order.eventId, organizationId },
      });
      if (event) await this.eventPhase.assertNotEnded(event);
    }

    const chargePfand = await this.shouldChargePfand(order);
    const added = await this.addItemToOrder(
      order,
      itemDto,
      user,
      chargePfand,
      chargePfand ? await this.vatRulesOf(order.organizationId) : DE_VAT_RULES,
    );
    await this.recalculateOrderTotals(order.id);
    await this.updateOrderStatus(order.id);

    this.logger.log(`Item added to order: ${order.orderNumber}`);
    // Cloud-TSE: Aenderung einer abgesicherten Bestellung (Bestellung-V1).
    void this.tseSigning?.signOrderChange(
      order.id,
      [{ item: added, quantity: added.quantity }],
      { userId: user.id },
    );

    return this.findOne(organizationId, orderId, user);
  }

  async updateItem(
    organizationId: string,
    orderId: string,
    itemId: string,
    updateDto: UpdateOrderItemDto,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    this.assertMayEditOrder(user, membership, order);

    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.CANCELLED
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_EDITABLE,
        message:
          'Abgeschlossene oder stornierte Bestellungen können nicht bearbeitet werden',
      });
    }

    const item = order.items.find((i) => i.id === itemId);
    if (!item) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
        message: 'Bestellposition nicht gefunden',
      });
    }

    if (item.status !== OrderItemStatus.PENDING) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ITEM_NOT_PENDING,
        message: 'Nur unbearbeitete Positionen können geändert werden',
      });
    }

    // Handle quantity change
    let tseQuantityDiff = 0;
    if (updateDto.quantity && updateDto.quantity !== item.quantity) {
      const quantityDiff = updateDto.quantity - item.quantity;
      tseQuantityDiff = quantityDiff;

      // Update stock
      if (item.product?.trackInventory) {
        const product = await this.productRepository.findOne({
          where: { id: item.productId },
        });

        if (product) {
          if (quantityDiff > 0 && product.stockQuantity < quantityDiff) {
            throw new BadRequestException({
              code: ErrorCodes.VALIDATION_ERROR,
              reason: ErrorReasons.INSUFFICIENT_STOCK_FOR_PRODUCT,
              message: `Nicht genügend Bestand für ${product.name}`,
              params: { product: product.name },
            });
          }

          const previousQuantity = product.stockQuantity;
          product.stockQuantity -= quantityDiff;
          await this.productRepository.save(product);

          await this.createStockMovement(
            product,
            order.eventId!,
            -quantityDiff,
            previousQuantity,
            product.stockQuantity,
            quantityDiff > 0
              ? StockMovementType.SALE
              : StockMovementType.SALE_CANCELLED,
            'order',
            order.id,
            'Bestellungsänderung',
            user.id,
          );

          // Notify POS terminals about stock change
          const event = order.eventId
            ? await this.eventRepository.findOne({
                where: {
                  id: order.eventId,
                  organizationId: order.organizationId,
                },
              })
            : null;
          if (event) {
            this.gatewayService.notifyProductUpdated(
              event.organizationId,
              event.id,
              {
                id: product.id,
                name: product.name,
                categoryId: product.categoryId,
                price: Number(product.price),
                isAvailable: product.isAvailable,
                isActive: product.isActive,
                stockQuantity: product.stockQuantity,
                trackInventory: product.trackInventory,
              },
            );
          }
        }
      }

      item.quantity = updateDto.quantity;
      // optionsPrice ist ein Aufpreis pro Stueck (wie beim Anlegen).
      item.totalPrice =
        (Number(item.unitPrice) + Number(item.optionsPrice)) *
        updateDto.quantity;
    }

    if (updateDto.notes !== undefined) {
      item.notes = updateDto.notes || null;
    }

    if (updateDto.kitchenNotes !== undefined) {
      item.kitchenNotes = updateDto.kitchenNotes || null;
    }

    await this.orderItemRepository.save(item);
    await this.recalculateOrderTotals(order.id);

    this.logger.log(`Item updated in order: ${order.orderNumber}`);
    if (tseQuantityDiff !== 0) {
      void this.tseSigning?.signOrderChange(
        order.id,
        [{ item, quantity: tseQuantityDiff }],
        { userId: user.id },
      );
    }

    return this.findOne(organizationId, orderId, user);
  }

  async removeItem(
    organizationId: string,
    orderId: string,
    itemId: string,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    this.assertMayEditOrder(user, membership, order);

    if (
      order.status === OrderStatus.COMPLETED ||
      order.status === OrderStatus.CANCELLED
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_EDITABLE,
        message:
          'Abgeschlossene oder stornierte Bestellungen können nicht bearbeitet werden',
      });
    }

    const item = order.items.find((i) => i.id === itemId);
    if (!item) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
        message: 'Bestellposition nicht gefunden',
      });
    }

    if (item.paidQuantity > 0) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ITEM_PAID_CANNOT_REMOVE,
        message: 'Bereits bezahlte Positionen können nicht entfernt werden',
      });
    }

    // Restore stock
    await this.restoreStockForItem(item, user.id);

    const removed = {
      productName: item.productName,
      unitPrice: item.unitPrice,
      optionsPrice: item.optionsPrice,
      quantity: item.quantity,
    };
    await this.orderItemRepository.remove(item);
    await this.recalculateOrderTotals(order.id);
    await this.updateOrderStatus(order.id);

    this.logger.log(`Item removed from order: ${order.orderNumber}`);
    void this.tseSigning?.signOrderChange(
      order.id,
      [{ item: removed, quantity: -removed.quantity }],
      { userId: user.id },
    );

    return this.findOne(organizationId, orderId, user);
  }

  // Status Updates

  async markItemReady(
    organizationId: string,
    orderId: string,
    itemId: string,
    user: User,
  ): Promise<Order> {
    await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    const item = order.items.find((i) => i.id === itemId);

    if (!item) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
        message: 'Bestellposition nicht gefunden',
      });
    }

    if (item.status === OrderItemStatus.CANCELLED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ITEM_CANCELLED,
        message: 'Stornierte Position kann nicht als fertig markiert werden',
      });
    }

    return this.processItemReady(organizationId, order, item);
  }

  async markItemReadyFromDevice(
    organizationId: string,
    itemId: string,
  ): Promise<Order> {
    const item = await this.orderItemRepository.findOne({
      where: { id: itemId },
      relations: ['order'],
    });

    if (!item) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
        message: 'Bestellposition nicht gefunden',
      });
    }

    if (!item.order || item.order.organizationId !== organizationId) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.ORDER_ACCESS_DENIED,
        message: 'Kein Zugriff auf diese Bestellung',
      });
    }

    if (item.status === OrderItemStatus.CANCELLED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ITEM_CANCELLED,
        message: 'Stornierte Position kann nicht als fertig markiert werden',
      });
    }

    const order = await this.orderRepository.findOne({
      where: { id: item.order.id, organizationId },
      relations: ['items', 'items.product', 'event'],
    });

    if (!order) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_NOT_FOUND,
        message: 'Bestellung nicht gefunden',
      });
    }

    return this.processItemReady(organizationId, order, item);
  }

  async markItemDelivered(
    organizationId: string,
    orderId: string,
    itemId: string,
    user: User,
  ): Promise<Order> {
    await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);
    const item = order.items.find((i) => i.id === itemId);

    if (!item) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
        message: 'Bestellposition nicht gefunden',
      });
    }

    item.status = OrderItemStatus.DELIVERED;
    item.deliveredAt = new Date();
    await this.orderItemRepository.save(item);
    await this.updateOrderStatus(order.id);

    this.logger.log(
      `Item marked delivered: ${item.id} in order ${order.orderNumber}`,
    );

    // Check if all items are delivered (collected)
    const updatedOrder = await this.findOne(organizationId, orderId, user);
    const activeItems = updatedOrder.items.filter(
      (i) => i.status !== OrderItemStatus.CANCELLED,
    );
    const allDelivered =
      activeItems.length > 0 &&
      activeItems.every((i) => i.status === OrderItemStatus.DELIVERED);

    const orderOnly = isOrdersOnly(await this.modeOrganization(organizationId));
    if (orderOnly) {
      // „Nur Bons“: Ausgabe statt Zahlung schliesst die Bestellung ab
      // (Theke/Abholung; Tische schliesst die Bedienung selbst).
      if (
        updatedOrder.status !== OrderStatus.COMPLETED &&
        shouldAutoCompleteOrderOnly(
          updatedOrder.fulfillmentType,
          updatedOrder.items,
        )
      ) {
        const now = new Date();
        // Positionen ohne Station (z. B. Getraenke) gelten als mitgegeben.
        const handedOver = handOverOnCompletion(updatedOrder.items, now);
        if (handedOver.length) await this.orderItemRepository.save(handedOver);
        updatedOrder.status = OrderStatus.COMPLETED;
        updatedOrder.completedAt = now;
        await this.orderRepository.save(updatedOrder);
      }
    } else if (
      updatedOrder.closedWithoutPaymentAt &&
      updatedOrder.status !== OrderStatus.COMPLETED &&
      workflowDoneForClose(updatedOrder.items)
    ) {
      // „Ohne Zahlung abgeschlossen“: wie bezahlt — mit der letzten
      // Stationsposition fertig.
      const now = new Date();
      const handedOver = handOverOnCompletion(updatedOrder.items, now);
      if (handedOver.length) await this.orderItemRepository.save(handedOver);
      updatedOrder.status = OrderStatus.COMPLETED;
      updatedOrder.completedAt = now;
      await this.orderRepository.save(updatedOrder);
    } else if (allDelivered) {
      // Auto-complete if all delivered and fully paid
      if (updatedOrder.paymentStatus === PaymentStatus.PAID) {
        updatedOrder.status = OrderStatus.COMPLETED;
        updatedOrder.completedAt = new Date();
        await this.orderRepository.save(updatedOrder);
      }
    }

    return updatedOrder;
  }

  /**
   * „Serviert“ an der Kasse (Spezifikation §3.4): Positionen `ready →
   * delivered`, ohne Benutzer, fuer die Organisation des Geraets. Alles oder
   * nichts: fremde/unbekannte Positionen → 404, nicht fertige → 400. Schon
   * servierte Positionen werden uebersprungen. Station und Verwaltung nutzen
   * weiter markItemDelivered.
   */
  async deliverItemsForDevice(
    organizationId: string,
    itemIds: string[],
  ): Promise<DeliverItemsResult> {
    const ids = Array.from(new Set(itemIds));
    const now = new Date();
    const orderOnly = isOrdersOnly(await this.modeOrganization(organizationId));

    const outcome = await this.orderRepository.manager.transaction(
      async (manager) => {
        const items = await manager.find(OrderItem, {
          where: { id: In(ids) },
          lock: { mode: 'pessimistic_write' },
        });
        const orderIds = Array.from(new Set(items.map((i) => i.orderId)));
        const orders = orderIds.length
          ? await manager.find(Order, {
              where: { id: In(orderIds), organizationId },
            })
          : [];
        const orderById = new Map(orders.map((o) => [o.id, o]));

        const found = new Map(
          items.filter((i) => orderById.has(i.orderId)).map((i) => [i.id, i]),
        );
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length) {
          throw new NotFoundException({
            code: ErrorCodes.NOT_FOUND,
            reason: ErrorReasons.ORDER_ITEM_NOT_FOUND,
            message:
              missing.length === 1
                ? 'Diese Position gibt es nicht (mehr).'
                : `${missing.length} Positionen gibt es nicht (mehr).`,
            params: { itemIds: missing },
          });
        }

        const notReady = [...found.values()].filter(
          (i) =>
            i.status !== OrderItemStatus.READY &&
            i.status !== OrderItemStatus.DELIVERED,
        );
        if (notReady.length) {
          throw new BadRequestException({
            code: ErrorCodes.VALIDATION_ERROR,
            reason: ErrorReasons.ORDER_ITEM_NOT_READY,
            message:
              notReady.length === 1
                ? `${notReady[0].productName} ist noch nicht fertig und kann nicht serviert werden.`
                : `${notReady.length} Positionen sind noch nicht fertig und können nicht serviert werden.`,
            params: {
              itemIds: notReady.map((i) => i.id),
              products: notReady.map((i) => i.productName),
            },
          });
        }

        const toDeliver = [...found.values()].filter(
          (i) => i.status === OrderItemStatus.READY,
        );
        const skipped = [...found.values()]
          .filter((i) => i.status === OrderItemStatus.DELIVERED)
          .map((i) => i.id);
        for (const item of toDeliver) {
          item.status = OrderItemStatus.DELIVERED;
          item.deliveredAt = now;
        }
        if (toDeliver.length) await manager.save(toDeliver);

        const changedOrders: Order[] = [];
        for (const orderId of new Set(toDeliver.map((i) => i.orderId))) {
          const order = await manager.findOne(Order, {
            where: { id: orderId, organizationId },
            relations: ['items'],
          });
          if (!order) continue;
          const previous = order.status;
          const previousReadyAt = order.readyAt;
          order.status = orderStatusFromItems(order.items, order.status);
          if (order.status === OrderStatus.READY && !order.readyAt) {
            order.readyAt = now;
          }
          // Wie markItemDelivered: alles ausgegeben und bezahlt → fertig.
          // „Nur Bons“: ausgegeben genuegt (nicht am Tisch).
          // „Ohne Zahlung abgeschlossen“: wie bezahlt, sobald keine Station
          // mehr arbeitet.
          const closedOutside =
            !orderOnly &&
            !!order.closedWithoutPaymentAt &&
            workflowDoneForClose(order.items);
          if (
            closedOutside ||
            (orderOnly
              ? shouldAutoCompleteOrderOnly(order.fulfillmentType, order.items)
              : order.status === OrderStatus.READY &&
                order.paymentStatus === PaymentStatus.PAID)
          ) {
            order.status = OrderStatus.COMPLETED;
            order.completedAt = now;
            if (orderOnly || closedOutside) {
              // Positionen ohne Station gelten mit der Ausgabe als mitgegeben.
              const handedOver = handOverOnCompletion(order.items, now);
              if (handedOver.length) await manager.save(handedOver);
            }
          }
          if (order.status !== previous || order.readyAt !== previousReadyAt) {
            await manager.update(
              Order,
              { id: order.id },
              {
                status: order.status,
                completedAt: order.completedAt,
                readyAt: order.readyAt,
              },
            );
          }
          changedOrders.push(order);
        }

        return {
          toDeliver,
          skipped,
          orders: changedOrders,
          orderById,
        };
      },
    );

    for (const item of outcome.toDeliver) {
      const order = outcome.orderById.get(item.orderId);
      this.gatewayService.notifyOrderItemStatusChanged(
        organizationId,
        order?.eventId ?? null,
        {
          orderId: item.orderId,
          orderNumber: order?.orderNumber ?? '',
          itemId: item.id,
          productName: item.productName,
          status: OrderItemStatus.DELIVERED,
          previousStatus: OrderItemStatus.READY,
        },
      );
    }
    for (const order of outcome.orders) {
      const before = outcome.orderById.get(order.id);
      if (before && before.status !== order.status) {
        this.gatewayService.notifyOrderUpdated(
          organizationId,
          order.eventId,
          order.id,
          {
            status: order.status,
            ...(order.status === OrderStatus.COMPLETED
              ? { completedAt: order.completedAt }
              : {}),
          },
        );
      }
    }

    if (outcome.toDeliver.length) {
      this.logger.log(
        `Device delivered ${outcome.toDeliver.length} item(s) in ${outcome.orders.length} order(s)`,
      );
    }

    return {
      delivered: outcome.toDeliver.map((i) => ({
        id: i.id,
        orderId: i.orderId,
        productName: i.productName,
      })),
      skipped: outcome.skipped,
      orders: outcome.orders.map((o) => ({ id: o.id, status: o.status })),
    };
  }

  /**
   * „Abgeholt“ (Theke) bzw. „Tisch abschließen“ an der Kasse in der
   * Betriebsart „Nur Bons“ (statt „Kassieren“): eine oder mehrere offene
   * Bestellungen, z. B. alle eines Tisches oder eine abgeholte
   * Thekenbestellung. Alles oder nichts.
   *
   * - Nur in der Betriebsart `orders_only` (sonst 400 ORDER_NOT_FULLY_PAID:
   *   sonst schliesst die Zahlung ab; ein Abschluss ohne Zahlung gibt es in
   *   `cashless` und `full` nicht).
   * - Abgeschlossene werden uebersprungen, stornierte → 400.
   * - Solange eine Station an einer Position arbeitet → 400
   *   ORDER_ITEMS_IN_PRODUCTION.
   * - Fertige Positionen gelten damit als ausgegeben (`delivered`).
   */
  async completeOrdersForDevice(
    organizationId: string,
    orderIds: string[],
  ): Promise<{ orders: { id: string; status: OrderStatus }[] }> {
    const ids = Array.from(new Set(orderIds));
    const organization = await this.modeOrganization(organizationId);
    if (!isOrdersOnly(organization)) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_FULLY_PAID,
        message:
          'Bestellungen werden in dieser Betriebsart mit der Zahlung abgeschlossen.',
      });
    }
    const now = new Date();

    const changed = await this.orderRepository.manager.transaction(
      async (manager) => {
        const orders = await manager.find(Order, {
          where: { id: In(ids), organizationId },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        const found = new Set(orders.map((o) => o.id));
        const missing = ids.filter((id) => !found.has(id));
        if (missing.length) {
          throw new NotFoundException({
            code: ErrorCodes.NOT_FOUND,
            reason: ErrorReasons.ORDER_NOT_FOUND,
            message: 'Bestellung nicht gefunden',
            params: { orderIds: missing },
          });
        }
        const items = await manager.find(OrderItem, {
          where: { orderId: In(ids) },
        });
        const result: Order[] = [];
        for (const order of orders) {
          if (order.status === OrderStatus.COMPLETED) continue;
          if (order.status === OrderStatus.CANCELLED) {
            throw new BadRequestException({
              code: ErrorCodes.VALIDATION_ERROR,
              reason: ErrorReasons.ORDER_CANCELLED_CANNOT_COMPLETE,
              message: 'Stornierte Bestellung kann nicht abgeschlossen werden',
            });
          }
          const own = items.filter((i) => i.orderId === order.id);
          assertOrderOnlyCompletable(own);
          // Fertige Positionen und solche ohne Station gelten als ausgegeben.
          const handedOver = handOverOnCompletion(own, now);
          if (handedOver.length) await manager.save(handedOver);
          await manager.update(
            Order,
            { id: order.id },
            { status: OrderStatus.COMPLETED, completedAt: now },
          );
          order.status = OrderStatus.COMPLETED;
          order.completedAt = now;
          result.push(order);
        }
        return result;
      },
    );

    for (const order of changed) {
      this.gatewayService.notifyOrderUpdated(
        organizationId,
        order.eventId,
        order.id,
        { status: OrderStatus.COMPLETED, completedAt: order.completedAt },
      );
    }
    if (changed.length) {
      this.logger.log(
        `Device completed ${changed.length} order(s) without payment (order-only mode)`,
      );
    }
    return {
      orders: changed.map((o) => ({ id: o.id, status: o.status })),
    };
  }

  /**
   * Neue Bestellung im Betriebsart `orders_only` abschliessen, wenn an keiner
   * Station etwas zu tun ist (`shouldAutoCompleteOrderOnly`). Die
   * Positionen ohne Station gelten dann als ausgegeben.
   */
  private async autoCompleteOrderOnly(
    orderId: string,
    fulfillmentType: OrderFulfillmentType,
  ): Promise<void> {
    const items = await this.orderItemRepository.find({ where: { orderId } });
    if (!shouldAutoCompleteOrderOnly(fulfillmentType, items)) return;
    const now = new Date();
    const handedOver = handOverOnCompletion(items, now);
    if (handedOver.length) await this.orderItemRepository.save(handedOver);
    await this.orderRepository.update(
      { id: orderId },
      { status: OrderStatus.COMPLETED, completedAt: now },
    );
  }

  /**
   * CHF: Trinkgeld und Rabatt in 0.05-Schritten (Design §3). Das
   * Trinkgeld kommt nach der Rundung auf die Summe.
   */
  private async assertInputsOnStep(
    organizationId: string,
    dto: { tipAmount?: number; discountAmount?: number },
  ): Promise<void> {
    if (!dto.tipAmount && !dto.discountAmount) return;
    assertFieldsOnStep(
      dto,
      ['tipAmount', 'discountAmount'],
      orgCurrency(await this.modeOrganization(organizationId)),
    );
  }

  /** Organisation mit allem, was die Betriebsart braucht. */
  private async modeOrganization(
    organizationId: string,
  ): Promise<Organization | null> {
    return this.organizationRepository.findOne({
      where: { id: organizationId },
      select: OPERATING_MODE_SELECT,
    });
  }

  async callOrder(
    organizationId: string,
    orderId: string,
    user: User,
  ): Promise<Order> {
    await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);

    this.logger.log(`Order called: ${order.orderNumber}`);

    return order;
  }

  async completeOrder(
    organizationId: string,
    orderId: string,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);

    const order = await this.findOne(organizationId, orderId, user);

    if (order.status === OrderStatus.COMPLETED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ALREADY_COMPLETED,
        message: 'Bestellung ist bereits abgeschlossen',
      });
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_CANCELLED_CANNOT_COMPLETE,
        message: 'Stornierte Bestellung kann nicht abgeschlossen werden',
      });
    }

    // Ohne vollstaendige Zahlung abschliessen (Betriebsart „Nur Bons“)
    // darf in der Verwaltung nur, wer Bestellungen verwalten darf; an der
    // Kasse geht das ueber POST /device-api/orders/complete.
    if (order.paymentStatus !== PaymentStatus.PAID) {
      assertMayManageOrders(user, membership);
    }

    // „Nur Bons“: abschliessen ohne Zahlung, aber nicht, solange eine
    // Station noch daran arbeitet.
    const now = new Date();
    const organization = await this.modeOrganization(organizationId);
    if (isOrdersOnly(organization)) {
      assertOrderOnlyCompletable(order.items ?? []);
      // Wie „Abgeholt“/„Tisch abschließen“ an der Kasse: nichts bleibt offen.
      const handedOver = handOverOnCompletion(order.items ?? [], now);
      if (handedOver.length) await this.orderItemRepository.save(handedOver);
    } else if (
      order.paymentStatus !== PaymentStatus.PAID &&
      !order.closedWithoutPaymentAt
    ) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_NOT_FULLY_PAID,
        message: 'Bestellung muss vollständig bezahlt sein',
      });
    }

    order.status = OrderStatus.COMPLETED;
    order.completedAt = now;
    await this.orderRepository.save(order);

    this.logger.log(`Order completed: ${order.orderNumber}`);

    const completedOrder = await this.findOne(organizationId, orderId, user);

    return completedOrder;
  }

  async cancelOrder(
    organizationId: string,
    orderId: string,
    cancelDto: CancelOrderDto,
    user: User,
  ): Promise<Order> {
    const membership = await this.checkMembership(organizationId, user.id);
    assertMayManageOrders(user, membership);

    const order = await this.findOne(organizationId, orderId, user);

    if (order.status === OrderStatus.COMPLETED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_COMPLETED_CANNOT_CANCEL,
        message: 'Abgeschlossene Bestellungen können nicht storniert werden',
      });
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.ORDER_ALREADY_CANCELLED,
        message: 'Bestellung ist bereits storniert',
      });
    }

    // Restore stock for all items
    for (const item of order.items) {
      await this.restoreStockForItem(item, user.id);
      item.status = OrderItemStatus.CANCELLED;
      await this.orderItemRepository.save(item);
    }

    order.status = OrderStatus.CANCELLED;
    order.cancelledAt = new Date();
    order.cancellationReason = cancelDto.reason || null;
    await this.orderRepository.save(order);

    this.logger.log(`Order cancelled: ${order.orderNumber}`);

    return this.findOne(organizationId, orderId, user);
  }

  // Private helper methods

  /**
   * Applies the shared QueryOrdersDto filters (everything except pagination
   * and includeItems) to a query builder. Used by findAll, getStats and the
   * CSV export (OrdersExportService) so their result sets can never diverge.
   */
  applyOrderFilters(
    queryBuilder: SelectQueryBuilder<Order>,
    alias: string,
    query: QueryOrdersDto,
  ): void {
    if (query.eventId) {
      queryBuilder.andWhere(`${alias}.eventId = :eventId`, {
        eventId: query.eventId,
      });
    }

    if (query.status) {
      queryBuilder.andWhere(`${alias}.status = :status`, {
        status: query.status,
      });
    }

    if (query.paymentStatus) {
      queryBuilder.andWhere(`${alias}.paymentStatus = :paymentStatus`, {
        paymentStatus: query.paymentStatus,
      });
    }

    if (query.source) {
      queryBuilder.andWhere(`${alias}.source = :source`, {
        source: query.source,
      });
    }

    if (query.fulfillmentType) {
      queryBuilder.andWhere(`${alias}.fulfillmentType = :fulfillmentType`, {
        fulfillmentType: query.fulfillmentType,
      });
    }

    if (query.dateFrom) {
      queryBuilder.andWhere(`${alias}.createdAt >= :dateFrom`, {
        // Lokaler Tagesbeginn. Der rohe String '2026-09-12' wurde in der
        // Datenbank als Mitternacht UTC gelesen (02:00 Uhr in Berlin) —
        // Bestellungen nach Mitternacht fehlten unter "heute".
        dateFrom: startOfDay(query.dateFrom),
      });
    }

    if (query.q || query.displayStatus || query.paymentMethod) {
      applyHistoryFilters(queryBuilder, alias, {
        q: query.q ?? null,
        displayStatuses: parseList(query.displayStatus, ORDER_DISPLAY_STATUSES),
        paymentMethods: parseList(query.paymentMethod, HISTORY_PAYMENT_FILTERS),
      });
    }

    if (query.deviceId) {
      queryBuilder.andWhere(`${alias}.createdByDeviceId = :filterDeviceId`, {
        filterDeviceId: query.deviceId,
      });
    }

    if (query.isTest !== undefined) {
      queryBuilder.andWhere(`${alias}.isTest = :filterIsTest`, {
        filterIsTest: query.isTest,
      });
    }

    // Zur Pruefung markiert (Design §3, `metadata.reviewRequired`).
    if (query.reviewRequired !== undefined) {
      const flagged = `${alias}.metadata @> CAST(:reviewRequiredJson AS jsonb)`;
      queryBuilder.andWhere(
        query.reviewRequired ? flagged : `NOT (${flagged})`,
        { reviewRequiredJson: REVIEW_REQUIRED_JSON },
      );
    }

    if (query.dateTo) {
      queryBuilder.andWhere(`${alias}.createdAt <= :dateTo`, {
        // Tagesende, nicht Mitternacht — sonst liefert dateFrom=dateTo
        // (die Dashboard-Kacheln fragen genau so nach "heute") nie etwas.
        dateTo: endOfDay(query.dateTo),
      });
    }
  }

  /**
   * Whether deposits apply to this order, per the org's fulfillment-type
   * policy. Betriebsart „Nur Bons“: nie (keine Betraege).
   */
  private async shouldChargePfand(order: Order): Promise<boolean> {
    const organization = await this.organizationRepository.findOne({
      where: { id: order.organizationId },
    });
    if (isOrdersOnly(organization)) return false;
    return isPfandChargedForFulfillment(
      order.fulfillmentType,
      organization?.settings,
    );
  }

  /** Umsatzsteuer-Regeln des Landes der Organisation (Pfand, Trinkgeld). */
  private async vatRulesOf(organizationId: string): Promise<CountryVatRules> {
    const organization = await this.organizationRepository.findOne({
      where: { id: organizationId },
      select: ['id', 'country'],
    });
    return vatRulesFor(organization?.country);
  }

  private async addItemToOrder(
    order: Order,
    itemDto:
      | AddOrderItemDto
      | {
          productId: string;
          quantity: number;
          notes?: string;
          kitchenNotes?: string;
          selectedOptions?: SelectedOptionDto[];
          isRefill?: boolean;
        },
    user: User,
    chargePfand: boolean,
    /** Laenderregeln: in der Schweiz ist Pfand kein Entgelt (Satz 0). */
    rules: CountryVatRules,
  ): Promise<OrderItem> {
    const product = await this.productRepository.findOne({
      where: orderProductWhere(order, itemDto.productId),
      relations: ['category', 'pfandType'],
    });

    if (!product) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.PRODUCT_NOT_FOUND,
        message: 'Produkt nicht gefunden',
      });
    }

    if (!product.isActive || !product.isAvailable) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.PRODUCT_UNAVAILABLE,
        message: `Produkt ${product.name} ist nicht verfügbar`,
        params: { product: product.name },
      });
    }

    // Check stock
    if (product.trackInventory && product.stockQuantity < itemDto.quantity) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.INSUFFICIENT_STOCK_FOR_PRODUCT,
        message: `Nicht genügend Bestand für ${product.name}`,
        params: { product: product.name },
      });
    }

    // Optionspreise aus der Produktdefinition, nie aus der Anfrage.
    const { selected: selectedOptions, optionsPrice } = priceSelectedOptions(
      product,
      itemDto.selectedOptions,
    );

    const unitPrice = Number(product.price);
    const totalPrice = (unitPrice + optionsPrice) * itemDto.quantity;

    // Resolve deposit (Pfand): charged per unit unless this is a refill or the
    // order's fulfillment type is exempt (e.g. table service).
    const isRefill = itemDto.isRefill === true;
    const depositAmount =
      chargePfand && !isRefill && product.pfandType
        ? Number(product.pfandType.amount)
        : 0;
    const pfandTypeId = depositAmount > 0 ? product.pfandTypeId : null;
    // Steuersatz des Pfands festhalten (Teil des Entgelts, Satz der Pfandart).
    const depositTaxRate =
      depositAmount > 0 ? pfandVatRate(product.pfandType, rules) : null;

    // Determine the next sort order
    const existingItems = await this.orderItemRepository.count({
      where: { orderId: order.id },
    });

    // Resolve production station: product overrides category
    const productionStationId =
      product.productionStationId ||
      product.category?.productionStationId ||
      null;

    const item = this.orderItemRepository.create({
      // Runden-Sender: Bestellung in der Verwaltung.
      addedByUserId: user?.id ?? null,
      orderId: order.id,
      productId: product.id,
      categoryId: product.categoryId,
      productName: product.name,
      categoryName: product.category?.name || '',
      quantity: itemDto.quantity,
      unitPrice,
      optionsPrice,
      // Satz des Produkts festhalten; daraus rechnen Bon und taxTotal.
      taxRate: Number(product.taxRate) || 0,
      totalPrice,
      options: { selected: selectedOptions },
      notes: itemDto.notes || null,
      kitchenNotes: itemDto.kitchenNotes || null,
      status: OrderItemStatus.PENDING,
      sortOrder: existingItems,
      productionStationId,
      pfandTypeId,
      depositAmount,
      depositTaxRate,
      isRefill,
    });

    await this.orderItemRepository.save(item);

    // Update stock
    if (product.trackInventory) {
      const previousQuantity = product.stockQuantity;
      product.stockQuantity -= itemDto.quantity;
      await this.productRepository.save(product);

      await this.createStockMovement(
        product,
        order.eventId!,
        -itemDto.quantity,
        previousQuantity,
        product.stockQuantity,
        StockMovementType.SALE,
        'order',
        order.id,
        'Bestellung',
        user.id,
      );

      // Notify POS terminals about stock change
      const event = order.eventId
        ? await this.eventRepository.findOne({
            where: {
              id: order.eventId,
              organizationId: order.organizationId,
            },
          })
        : null;
      if (event) {
        this.gatewayService.notifyProductUpdated(
          event.organizationId,
          event.id,
          {
            id: product.id,
            name: product.name,
            categoryId: product.categoryId,
            price: Number(product.price),
            isAvailable: product.isAvailable,
            isActive: product.isActive,
            stockQuantity: product.stockQuantity,
            trackInventory: product.trackInventory,
          },
        );
      }
    }

    return item;
  }

  private async restoreStockForItem(
    item: OrderItem,
    userId: string,
  ): Promise<void> {
    const product = await this.productRepository.findOne({
      where: { id: item.productId },
    });

    if (product?.trackInventory) {
      const previousQuantity = product.stockQuantity;
      product.stockQuantity += item.quantity;
      await this.productRepository.save(product);

      const order = await this.orderRepository.findOne({
        where: { id: item.orderId },
      });

      if (order) {
        await this.createStockMovement(
          product,
          order.eventId!,
          item.quantity,
          previousQuantity,
          product.stockQuantity,
          StockMovementType.SALE_CANCELLED,
          'order',
          order.id,
          'Stornierung',
          userId,
        );

        // Notify POS terminals about stock restoration
        const event = order.eventId
          ? await this.eventRepository.findOne({
              where: {
                id: order.eventId,
                organizationId: order.organizationId,
              },
            })
          : null;
        if (event) {
          this.gatewayService.notifyProductUpdated(
            event.organizationId,
            event.id,
            {
              id: product.id,
              name: product.name,
              categoryId: product.categoryId,
              price: Number(product.price),
              isAvailable: product.isAvailable,
              isActive: product.isActive,
              stockQuantity: product.stockQuantity,
              trackInventory: product.trackInventory,
            },
          );
        }
      }
    }
  }

  private async createStockMovement(
    product: Product,
    eventId: string,
    quantity: number,
    quantityBefore: number,
    quantityAfter: number,
    type: StockMovementType,
    referenceType: string,
    referenceId: string,
    reason: string,
    userId: string,
  ): Promise<void> {
    const movement = this.stockMovementRepository.create({
      productId: product.id,
      eventId,
      quantity,
      quantityBefore,
      quantityAfter,
      type,
      referenceType,
      referenceId,
      reason,
      createdByUserId: userId,
    });
    await this.stockMovementRepository.save(movement);
  }

  private async processItemReady(
    organizationId: string,
    order: Order,
    item: OrderItem,
  ): Promise<Order> {
    const previousStatus = item.status;
    item.status = OrderItemStatus.READY;
    item.readyAt = new Date();
    await this.orderItemRepository.save(item);

    this.logger.log(
      `Item marked ready: ${item.id} in order ${order.orderNumber}`,
    );

    await this.updateOrderStatus(order.id);

    // Kassen zeigen den Tisch dann als „wartet“ (Spezifikation §2.4 b).
    this.gatewayService.notifyOrderItemStatusChanged(
      organizationId,
      order.eventId,
      {
        orderId: order.id,
        orderNumber: order.orderNumber,
        itemId: item.id,
        productName: item.productName,
        status: OrderItemStatus.READY,
        previousStatus,
      },
    );

    return this.reloadOrder(organizationId, order.id);
  }

  private async reloadOrder(
    organizationId: string,
    orderId: string,
  ): Promise<Order> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId, organizationId },
      relations: ['items', 'items.product', 'createdByUser', 'event'],
    });

    if (!order) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORDER_NOT_FOUND,
        message: 'Bestellung nicht gefunden',
      });
    }

    return order;
  }

  private async printToStation(
    organizationId: string,
    station: ProductionStation,
    order: Order,
    items: OrderItem[],
  ): Promise<void> {
    if (!station.printerId) return;

    try {
      await this.printJobsService.createFromWorkflow(
        organizationId,
        station.printerId,
        null,
        order.id,
        1,
        {
          order,
          orderNumber: order.orderNumber,
          dailyNumber: order.dailyNumber,
          tableNumber: order.tableNumber,
          stationName: station.name,
          // Bestellungen aus der Verwaltung: angelegt von einem Web-Nutzer,
          // ohne Geraet (`createdByUser` ist hier schon geladen).
          ...orderStaffPayload({
            userName: personName(order.createdByUser),
            deviceName: null,
          }),
          items: items.map((i) => ({
            productName: i.productName,
            categoryName: i.categoryName,
            quantity: i.quantity,
            notes: i.notes,
            kitchenNotes: i.kitchenNotes,
            options: i.options,
          })),
        },
      );
    } catch (err) {
      this.logger.error(
        `Station printing failed for ${station.name}: ${(err as Error).message}`,
      );
    }
  }

  private async recalculateOrderTotals(orderId: string): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ['items'],
    });

    if (!order) return;

    let subtotal = 0;
    let pfandTotal = 0;

    for (const item of order.items) {
      if (item.status !== OrderItemStatus.CANCELLED) {
        subtotal += Number(item.totalPrice);
        pfandTotal += Number(item.depositAmount) * item.quantity;
      }
    }

    order.subtotal = subtotal;
    order.pfandTotal = pfandTotal;

    // Cap the discount at the subtotal so the order total can never go negative —
    // any voucher value beyond the order amount is forfeited (not paid out).
    // Pfand (deposit) is added on top and is never discounted. It is part of
    // the consideration: taxTotal includes it at the rate of its Pfand type.
    const effectiveDiscount = Math.min(Number(order.discountAmount), subtotal);
    order.discountAmount = effectiveDiscount;

    // Preise sind brutto: gespeichert wird die enthaltene Steuer, gerechnet
    // wie auf dem Bon (siehe orderTaxTotal), nach Abzug des Rabatts.
    const organization = await this.organizationRepository.findOne({
      where: { id: order.organizationId },
      select: ['id', 'settings', 'country'],
    });
    // Die Servicegebuehr (Shop) bleibt Teil der Bestellung; CHF wird vor
    // dem Trinkgeld auf 0.05 gerundet (Rundungszeile, Design §3).
    applyOrderRounding(order, orgCurrency(organization));
    order.taxTotal = orderTaxTotal(
      order.items,
      effectiveDiscount,
      organization?.settings?.vatExempt,
      vatRulesFor(organization?.country),
      serviceFeeOf(order),
      order.roundingAmount,
    );

    await this.orderRepository.save(order);
  }

  private async updateOrderStatus(orderId: string): Promise<void> {
    const order = await this.orderRepository.findOne({
      where: { id: orderId },
      relations: ['items'],
    });

    if (!order) return;

    order.status = orderStatusFromItems(order.items, order.status);
    if (order.status === OrderStatus.READY && !order.readyAt) {
      order.readyAt = new Date();
    }

    await this.orderRepository.save(order);
  }

  private async checkMembership(
    organizationId: string,
    userId: string,
  ): Promise<UserOrganization> {
    const membership = await this.userOrganizationRepository.findOne({
      where: { organizationId, userId },
    });

    if (!membership) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.ORGANIZATION_ACCESS_DENIED,
        message: 'Kein Zugriff auf diese Organisation',
      });
    }
    return membership;
  }

  /**
   * Bezahlte oder teilbezahlte Bestellungen (und solche, die ohne Zahlung
   * abgeschlossen wurden) aendert nur, wer Bestellungen verwalten darf.
   */
  private assertMayEditOrder(
    user: User,
    membership: UserOrganization,
    order: Order,
  ): void {
    if (
      order.paymentStatus !== PaymentStatus.UNPAID ||
      order.closedWithoutPaymentAt
    ) {
      assertMayManageOrders(user, membership);
    }
  }
}
