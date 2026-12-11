import {
  Entity,
  Column,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Index,
} from 'typeorm';
import { BaseEntity } from './base.entity';
import { Organization } from './organization.entity';
import { Event } from './event.entity';
import { User } from './user.entity';
import { Device } from './device.entity';
import { OnlineOrderSession } from './online-order-session.entity';
import { DiningTable } from './dining-table.entity';
import { OrderItem } from './order-item.entity';
import { Payment } from './payment.entity';
import { numericTransformer } from '../transformers/numeric.transformer';

export enum OrderStatus {
  OPEN = 'open',
  IN_PROGRESS = 'in_progress',
  READY = 'ready',
  COMPLETED = 'completed',
  CANCELLED = 'cancelled',
}

export enum PaymentStatus {
  UNPAID = 'unpaid',
  PARTLY_PAID = 'partly_paid',
  PAID = 'paid',
  REFUNDED = 'refunded',
}

export enum OrderSource {
  POS = 'pos',
  ONLINE = 'online',
  QR_ORDER = 'qr_order',
}

export enum OrderPriority {
  NORMAL = 'normal',
  HIGH = 'high',
  RUSH = 'rush',
}

export enum OrderFulfillmentType {
  TABLE_SERVICE = 'table_service',
  COUNTER_PICKUP = 'counter_pickup',
}

/** `orders.metadata` (siehe dort). */
export interface OrderMetadata {
  reviewRequired?: boolean;
  totalMismatch?: Record<string, unknown>;
  [key: string]: unknown;
}

@Entity('orders')
@Index(['organizationId', 'createdAt'])
@Index(['orderNumber'])
@Index(['eventId', 'dailyNumber'])
@Index(['status', 'paymentStatus'])
export class Order extends BaseEntity {
  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'event_id', type: 'uuid', nullable: true })
  eventId: string | null;

  @Column({ name: 'order_number', type: 'varchar', length: 50 })
  orderNumber: string;

  @Column({ name: 'daily_number', type: 'int' })
  dailyNumber: number;

  /**
   * Tischbezeichnung als Snapshot (Anzeige, Bons, Gruppierung ueber
   * `upper(trim(table_number))`). Bei Umbenennung eines Tisches werden nur
   * offene Bestellungen nachgezogen.
   */
  @Column({ name: 'table_number', type: 'varchar', length: 50, nullable: true })
  tableNumber: string | null;

  /** Vordefinierter Tisch, best effort; null bei freier Nummer/Altdaten. */
  @Column({ name: 'table_id', type: 'uuid', nullable: true })
  tableId: string | null;

  /** Wann die Kasse eine Gastbestellung (Shop/QR) quittiert hat. */
  @Column({
    name: 'acknowledged_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  acknowledgedAt: Date | null;

  /**
   * Von der Kasse je Anlageversuch vergebene UUID. Eine Wiederholung mit
   * derselben ID liefert die bestehende Bestellung (eindeutig je
   * Organisation, Index `UQ_orders_org_client_request`).
   */
  @Column({ name: 'client_request_id', type: 'uuid', nullable: true })
  clientRequestId: string | null;

  /**
   * Im Testmodus der Veranstaltung entstanden. Wird beim Anlegen gesetzt
   * (saveOrderWithNumbers) und beim Aktivieren der Veranstaltung samt
   * abhaengiger Daten geloescht (TestOrderCleanupService).
   */
  @Column({ name: 'is_test', type: 'boolean', default: false })
  isTest: boolean;

  @Column({
    name: 'customer_name',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  customerName: string | null;

  @Column({
    name: 'customer_phone',
    type: 'varchar',
    length: 50,
    nullable: true,
  })
  customerPhone: string | null;

  @Column({
    type: 'enum',
    enum: OrderStatus,
    enumName: 'order_status',
    default: OrderStatus.OPEN,
  })
  status: OrderStatus;

  @Column({
    name: 'payment_status',
    type: 'enum',
    enum: PaymentStatus,
    enumName: 'order_payment_status',
    default: PaymentStatus.UNPAID,
  })
  paymentStatus: PaymentStatus;

  @Column({
    type: 'enum',
    enum: OrderSource,
    enumName: 'order_source',
    default: OrderSource.POS,
  })
  source: OrderSource;

  @Column({
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  subtotal: number;

  @Column({
    name: 'tax_total',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  taxTotal: number;

  @Column({
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  total: number;

  @Column({
    name: 'paid_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  paidAmount: number;

  @Column({
    name: 'tip_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  tipAmount: number;

  /**
   * Servicegebuehr (Shop), brutto, in `total` enthalten — eine eigene
   * Leistung des Vereins mit eigenem Steuersatz (`serviceFeeTaxRate`),
   * eigene Zeile auf Bon, Kassenbeleg und DSFinV-K.
   */
  @Column({
    name: 'service_fee',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  serviceFee: number;

  /** Steuersatz der Servicegebuehr beim Bezahlen (Schnappschuss). */
  @Column({
    name: 'service_fee_tax_rate',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  serviceFeeTaxRate: number | null;

  @Column({
    name: 'discount_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  discountAmount: number;

  @Column({
    name: 'discount_reason',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  discountReason: string | null;

  /**
   * Summe aller Erstattungen (positiv). Der Ursprungsbeleg (`total`,
   * `paidAmount`) bleibt unveraendert; was erstattet wurde, steht als
   * eigener Gegenbeleg in `refunds`.
   */
  @Column({
    name: 'refunded_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  refundedAmount: number;

  /** Total deposit ("Pfand") charged on this order. Part of `total` and of `taxTotal` (rate of the Pfand type; before 2026-11: not taxed), shown apart from goods revenue. */
  @Column({
    name: 'pfand_total',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  pfandTotal: number;

  /**
   * Rundung des Zahlbetrags vor Trinkgeld auf den Schritt der Waehrung
   * (CHF 0.05, Design §3), in `total` enthalten; EUR immer 0. Berechnet
   * von `applyOrderRounding` (`orders/order-totals.ts`).
   */
  @Column({
    name: 'rounding_amount',
    type: 'decimal',
    precision: 10,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  roundingAmount: number;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  /**
   * Kennzeichen der Bestellung. `reviewRequired: true` mit
   * `totalMismatch`: eine schon belastete Karte wurde gebucht, obwohl ihr
   * Betrag nicht zum Zahlbetrag passte — zur Pruefung (Design §3).
   */
  @Column({ type: 'jsonb', default: {} })
  metadata: OrderMetadata;

  @Column({
    type: 'enum',
    enum: OrderPriority,
    enumName: 'order_priority',
    default: OrderPriority.NORMAL,
  })
  priority: OrderPriority;

  @Column({
    name: 'fulfillment_type',
    type: 'enum',
    enum: OrderFulfillmentType,
    enumName: 'order_fulfillment_type',
    default: OrderFulfillmentType.COUNTER_PICKUP,
  })
  fulfillmentType: OrderFulfillmentType;

  @Column({
    name: 'estimated_ready_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  estimatedReadyAt: Date | null;

  @Column({
    name: 'ready_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  readyAt: Date | null;

  @Column({
    name: 'completed_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  completedAt: Date | null;

  /**
   * „Ohne Zahlung abschließen“ (Bargeld-Regel DE ohne TSE): Die Bestellung
   * wurde ausserhalb von OpenEOS bezahlt (offene Ladenkasse) und gilt damit
   * als erledigt — ohne Zahlung, ohne bezahlten Betrag. Offen fuer eine
   * Zahlung ist sie danach nicht mehr; abgeschlossen ist sie, sobald keine
   * Station mehr daran arbeitet. Siehe close-without-payment.ts.
   */
  @Column({
    name: 'closed_without_payment_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  closedWithoutPaymentAt: Date | null;

  @Column({
    name: 'cancelled_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  cancelledAt: Date | null;

  @Column({
    name: 'cancellation_reason',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  cancellationReason: string | null;

  @Column({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId: string | null;

  @Column({ name: 'created_by_device_id', type: 'uuid', nullable: true })
  createdByDeviceId: string | null;

  /** Bedienung, die die Bestellung aufgenommen hat (Kasse mit Bedienungs-Sitzung). */
  @Column({ name: 'created_by_waiter_id', type: 'uuid', nullable: true })
  createdByWaiterId: string | null;

  /**
   * Verantwortliche Bedienung (Tischbesitz). Beim Anlegen = aufnehmende
   * Bedienung; spaeter uebergebbar (P5).
   */
  @Column({ name: 'waiter_id', type: 'uuid', nullable: true })
  waiterId: string | null;

  @Column({ name: 'online_session_id', type: 'uuid', nullable: true })
  onlineSessionId: string | null;

  // Relations
  @ManyToOne(() => Organization, (org) => org.orders, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organization_id' })
  organization: Organization;

  @ManyToOne(() => Event, (event) => event.orders, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'event_id' })
  event: Event | null;

  @ManyToOne(() => User, (user) => user.createdOrders, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by_user_id' })
  createdByUser: User | null;

  @ManyToOne(() => Device, (device) => device.createdOrders, {
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'created_by_device_id' })
  createdByDevice: Device | null;

  @ManyToOne(() => DiningTable, { onDelete: 'SET NULL' })
  @JoinColumn({ name: 'table_id' })
  table: DiningTable | null;

  @ManyToOne(() => OnlineOrderSession, (session) => session.orders, {
    onDelete: 'SET NULL',
  })
  @JoinColumn({ name: 'online_session_id' })
  onlineSession: OnlineOrderSession | null;

  @OneToMany(() => OrderItem, (item) => item.order, { cascade: true })
  items: OrderItem[];

  @OneToMany(() => Payment, (payment) => payment.order)
  payments: Payment[];

  // Helper methods
  get remainingAmount(): number {
    return Number(this.total) - Number(this.paidAmount);
  }

  isFullyPaid(): boolean {
    return Number(this.paidAmount) >= Number(this.total);
  }
}
