import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

/** Schluessel fuer die Beschriftung eines Steuersatzes in der Oberflaeche. */
export const TAX_LABEL_KEYS = [
  'standard',
  'reduced',
  'special',
  'zero',
  'zeroNotTaxable',
  'exempt',
] as const;
export type TaxLabelKey = (typeof TAX_LABEL_KEYS)[number];

/**
 * Umsatzsteuersatz eines Landes mit Gueltigkeit. `validFrom` gilt
 * einschliesslich, `validTo` ausschliesslich (leer = unbefristet). Beides
 * sind Kalendertage (`YYYY-MM-DD`), kein Zeitpunkt. Ein Land kann mehrere
 * Saetze mit derselben Beschriftung haben (z. B. BE `reduced` 12 und 6).
 */
@Entity('tax_rates')
@Unique('UQ_tax_rates_country_label_rate_from', [
  'country',
  'labelKey',
  'rate',
  'validFrom',
])
export class TaxRate {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'char', length: 2 })
  country: string;

  @Column({
    type: 'decimal',
    precision: 5,
    scale: 2,
    transformer: {
      to: (value: number) => value,
      from: (value: string | number) => Number(value),
    },
  })
  rate: number;

  @Column({ name: 'label_key', type: 'varchar', length: 20 })
  labelKey: TaxLabelKey;

  @Column({ name: 'valid_from', type: 'date' })
  validFrom: string;

  @Column({ name: 'valid_to', type: 'date', nullable: true })
  validTo: string | null;

  /**
   * Satz, den dieser ausdruecklich ablaest (`replacesId` beim Anlegen durch
   * den Super-Admin). Nur solche Verknuepfungen verschiebt der Nachfolge-Job
   * (`TaxRateSuccessionJob`); parallele Saetze und Seeds haben keinen.
   */
  @Column({ name: 'replaces_id', type: 'uuid', nullable: true })
  replacesId: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp with time zone' })
  createdAt: Date;
}
