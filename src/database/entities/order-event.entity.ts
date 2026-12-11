import { Entity, Column, ManyToOne, JoinColumn, Index } from 'typeorm';
import { BaseEntity } from './base.entity';
import { Order } from './order.entity';

/**
 * Verlauf einer Bestellung fuer Vorgaenge, die sich nicht aus den
 * Zeitstempeln der Bestellung, Positionen und Zahlungen ablesen lassen:
 * Storno von Positionen, Erstattungen (auch gescheiterte Versuche beim
 * Anbieter), Nachdrucke. Jede Storno-/Erstattungsaktion steht hier mit
 * Geraet und Bediener (Protokoll).
 */
export const ORDER_EVENT_TYPES = [
  'items_cancelled',
  'order_cancelled',
  'refunded',
  'refund_failed',
  'receipt_reprinted',
  'tickets_reprinted',
  'refund_receipt_reprinted',
  /** Tisch bzw. Bestellung an eine andere Bedienung uebergeben. */
  'transferred',
  /** Digitaler Beleg: QR-Code/Link erzeugt (ohne Gaesteangaben). */
  'receipt_link_created',
  /** Beleg per E-Mail (nur Ergebnis, keine Adresse). */
  'receipt_emailed',
  /** Bewirtungsbeleg ausgestellt (Nummer). */
  'hospitality_receipt_issued',
  /** Bewirtungsbeleg ausgegeben (Druck, QR-Code, E-Mail; Original/Kopie). */
  'hospitality_receipt_output',
  /**
   * Schon belastete Karte gebucht, obwohl ihr Betrag nicht zum Zahlbetrag
   * passte (oder Eingaben ausserhalb des Schritts): zur Pruefung markiert.
   */
  'payment_total_mismatch',
  /** Pruefung erledigt (Verwaltung), Kennzeichen entfernt. */
  'review_resolved',
  /** Wiederholung einer schon gebuchten Zahlung erkannt, nichts gebucht. */
  'payment_repeat_ignored',
] as const;
export type OrderEventType = (typeof ORDER_EVENT_TYPES)[number];

@Entity('order_events')
@Index(['orderId', 'createdAt'])
export class OrderEvent extends BaseEntity {
  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ name: 'order_id', type: 'uuid' })
  orderId: string;

  @Column({ type: 'varchar', length: 40 })
  type: OrderEventType;

  @Column({ name: 'device_id', type: 'uuid', nullable: true })
  deviceId: string | null;

  @Column({ name: 'user_id', type: 'uuid', nullable: true })
  userId: string | null;

  @Column({ name: 'waiter_id', type: 'uuid', nullable: true })
  waiterId: string | null;

  @Column({ name: 'actor_name', type: 'varchar', length: 255, nullable: true })
  actorName: string | null;

  @Column({ type: 'jsonb', default: {} })
  data: Record<string, unknown>;

  @ManyToOne(() => Order, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'order_id' })
  order: Order;
}
