import { ConflictException } from '@nestjs/common';
import { In, Raw, type EntityManager } from 'typeorm';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import {
  Payment,
  PaymentMethod,
  PaymentProvider,
  PaymentTransactionStatus,
} from '../../database/entities/payment.entity';
import { TokenTransaction } from '../../database/entities/token-transaction.entity';

/*
 * Eine Transaktions-ID einer Karten-/SumUp-Zahlung steht fuer genau eine
 * Belastung und wird je Organisation nur einmal gebucht (Design §3).
 * Gilt fuer jede Buchung, die eine solche ID
 * mitbringt: Sammelzahlung und Bestellung mit Zahlung (`settle`, dort mit
 * Erkennung von Wiederholungen), Einzel- und Teilzahlung (Kasse und
 * Verwaltung) und Markenverkauf per Karte/SumUp.
 */

/**
 * Namensraum der Advisory-Lock je Organisation und Transaktions-ID (erster
 * Schluessel von pg_advisory_xact_lock, wie die Nummernvergabe 41_201 ff.):
 * zwei gleichzeitige Buchungen derselben Belastung laufen nacheinander.
 */
export const PAYMENT_TRANSACTION_LOCK_NAMESPACE = 41_204;

/**
 * Zahlarten, bei denen das Geld schon geflossen ist, wenn die Kasse bucht
 * (fremdes Kartengeraet, SumUp-Leser: erst belasten, dann buchen). Eine
 * solche Zahlung wird nie wegen ihres Betrags abgelehnt (Design §3): ein
 * Gast, der bezahlt hat, darf nicht mit einer unbuchbaren Bestellung
 * dastehen. Bar, Wertmarken und Testzahlungen koennen noch abgelehnt
 * werden — dort ist noch kein Geld geflossen.
 */
export const CHARGED_PAYMENT_METHODS: ReadonlySet<PaymentMethod> = new Set([
  PaymentMethod.CARD,
  PaymentMethod.SUMUP_TERMINAL,
]);

/** Anbieter einer Zahlart (`payments.payment_provider`). */
export function providerForMethod(method: PaymentMethod): PaymentProvider {
  switch (method) {
    case PaymentMethod.TOKENS:
      return PaymentProvider.TOKENS;
    case PaymentMethod.CARD:
      return PaymentProvider.CARD;
    case PaymentMethod.SUMUP_TERMINAL:
    case PaymentMethod.SUMUP_ONLINE:
      return PaymentProvider.SUMUP;
    case PaymentMethod.TEST_CASH:
    case PaymentMethod.TEST_CARD:
      return PaymentProvider.TEST;
    default:
      return PaymentProvider.CASH;
  }
}

/** Gespeicherte Form einer Transaktions-ID (Leerzeichen zaehlen nicht). */
export const transactionIdOf = (
  value: string | null | undefined,
): string | null => value?.trim() || null;

/**
 * Transaktions-ID, die eine Belastung belegt: nur bei Karte/SumUp, sonst
 * (Bar, Testzahlung, ohne ID) null.
 */
export function chargedTransactionId(
  paymentMethod: string,
  providerTransactionId: string | null | undefined,
): string | null {
  return CHARGED_PAYMENT_METHODS.has(paymentMethod as PaymentMethod)
    ? transactionIdOf(providerTransactionId)
    : null;
}

/** 409: diese Kartenbelastung ist schon gebucht — fuer andere Buchungen. */
export function transactionAlreadyBookedError(
  providerTransactionId: string,
): ConflictException {
  return new ConflictException({
    code: ErrorCodes.PAYMENT_TRANSACTION_ALREADY_BOOKED,
    reason: ErrorReasons.PAYMENT_TRANSACTION_ALREADY_BOOKED,
    message:
      'Diese Kartenzahlung ist schon gebucht und wurde nicht noch einmal gebucht. Lade die offenen Bestellungen neu und prüfe, was noch offen ist.',
    // Ohne die Bestellungen der ersten Buchung: sie gehen die anfragende
    // Kasse nichts an.
    params: { providerTransactionId },
  });
}

/**
 * Zahlungen, die eine Belastung belegen: erfasst oder (danach) erstattet.
 * Eine erstattete Belastung ist trotzdem gebucht worden.
 */
export const BOOKED_PAYMENT_STATUSES = [
  PaymentTransactionStatus.CAPTURED,
  PaymentTransactionStatus.REFUNDED,
];

/**
 * Spalte `provider_transaction_id` gleich dieser ID, Leerzeichen am Rand
 * nicht mitgezaehlt (aeltere Zeilen und die Verwaltung speichern die ID
 * ungekuerzt). Passt zu den Indizes auf `TRIM(provider_transaction_id)`.
 */
export const sameTransactionId = (transactionId: string) =>
  Raw(
    (column) =>
      `${column} IS NOT NULL AND TRIM(${column}) = :providerTransactionId`,
    { providerTransactionId: transactionId },
  );

/** Schon mit dieser Transaktions-ID gebuchte Zeilen der Organisation. */
export interface BookedTransaction {
  /** Erfasste Zahlungen (Bestellungen der Organisation). */
  payments: Payment[];
  /** Markenverkaeufe. */
  tokenSales: TokenTransaction[];
}

/**
 * Sperre je Organisation und Transaktions-ID (bis zum Ende der
 * Transaktion), dann die schon gebuchten Zeilen mit dieser ID suchen:
 * Zahlungen (erfasst oder erstattet) und Markenverkaeufe, die ID ohne
 * Leerzeichen am Rand verglichen. In der ganzen Organisation (nie
 * darueber hinaus), nicht nur an den angefragten Bestellungen: die
 * Zeilensperren der Bestellungen trennen zwei Anfragen mit verschiedenen
 * Bestellungen nicht, die Sperre schon. Findet auch Buchungen von vor
 * `payment_transactions`.
 */
export async function lockAndFindBookedTransaction(
  manager: EntityManager,
  organizationId: string,
  transactionId: string,
): Promise<BookedTransaction> {
  await manager.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
    PAYMENT_TRANSACTION_LOCK_NAMESPACE,
    `${organizationId}:${transactionId}`,
  ]);
  const payments = await manager.find(Payment, {
    where: {
      providerTransactionId: sameTransactionId(transactionId),
      status: In(BOOKED_PAYMENT_STATUSES),
      order: { organizationId },
    },
  });
  const tokenSales = await manager.find(TokenTransaction, {
    where: {
      organizationId,
      providerTransactionId: sameTransactionId(transactionId),
    },
  });
  return { payments, tokenSales };
}

/**
 * Die Belastung fuer diese Buchung beanspruchen: eine Zeile in
 * `payment_transactions` je Organisation, Anbieter und ID, in der
 * Transaktion der Buchung (einmal je Belastung, auch wenn eine
 * Sammelzahlung die ID an mehrere Zahlungen schreibt). Gibt es die Zeile
 * schon, ist die Belastung gebucht: 409 PAYMENT_TRANSACTION_ALREADY_BOOKED.
 * Die Datenbank sichert so ab, was die Sperre und die Suche pruefen; fuer
 * Buchungen von vor der Tabelle bleibt die Suche
 * (`lockAndFindBookedTransaction`).
 */
export async function claimTransaction(
  manager: EntityManager,
  organizationId: string,
  provider: PaymentProvider,
  transactionId: string,
): Promise<void> {
  // ON CONFLICT DO NOTHING statt Fehler: die Transaktion der Buchung bleibt
  // gueltig, der Aufrufer bekommt die 409.
  const inserted: unknown[] = await manager.query(
    `INSERT INTO payment_transactions (organization_id, provider, provider_transaction_id)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING provider_transaction_id`,
    [organizationId, provider, transactionId],
  );
  if (inserted.length === 0) {
    throw transactionAlreadyBookedError(transactionId);
  }
}

/**
 * Buchung ohne Erkennung von Wiederholungen (Einzel-, Teilzahlung,
 * Markenverkauf): Karte/SumUp mit Transaktions-ID nur, wenn die ID in der
 * Organisation noch nirgends gebucht ist — sonst 409
 * PAYMENT_TRANSACTION_ALREADY_BOOKED und nichts wird gebucht. Beansprucht
 * die Belastung danach (`claimTransaction`). Innerhalb der Transaktion der
 * Buchung aufrufen (Sperre und Anspruch gelten mit ihr). Andere Zahlarten
 * und Zahlungen ohne ID: nichts zu pruefen.
 */
export async function assertTransactionNotBooked(
  manager: EntityManager,
  organizationId: string,
  paymentMethod: string,
  providerTransactionId: string | null | undefined,
): Promise<void> {
  const transactionId = chargedTransactionId(
    paymentMethod,
    providerTransactionId,
  );
  if (!transactionId) return;
  const booked = await lockAndFindBookedTransaction(
    manager,
    organizationId,
    transactionId,
  );
  if (booked.payments.length > 0 || booked.tokenSales.length > 0) {
    throw transactionAlreadyBookedError(transactionId);
  }
  await claimTransaction(
    manager,
    organizationId,
    providerForMethod(paymentMethod as PaymentMethod),
    transactionId,
  );
}
