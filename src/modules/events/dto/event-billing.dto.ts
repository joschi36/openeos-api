import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsDefined,
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { EventVenueDto } from './event-venue.dto';

const WITH_TSE_DESCRIPTION =
  'Nur Bestandsorganisationen in Deutschland (Bargeld ohne TSE): Antwort auf „Mit Cloud-TSE (Bargeld rechtssicher)?“. ' +
  '`true` stellt beim Freischalten auf „Alle Funktionen“ um, schaltet die Integration `tse` ein und die TSE wird automatisch angelegt; ' +
  '`false` oder fehlend: alles bleibt, wie es ist. Bei „Alle Funktionen“ in Deutschland gehört die TSE immer dazu, sonst wird der Wert ignoriert.';

export class OrderInvoiceBillingAddressDto {
  @ApiProperty({ example: 'Musterstraße 1' })
  @IsString()
  @IsNotEmpty()
  street: string;

  @ApiProperty({ example: '12345' })
  @IsString()
  @IsNotEmpty()
  zip: string;

  @ApiProperty({ example: 'Musterstadt' })
  @IsString()
  @IsNotEmpty()
  city: string;
}

export class OrderInvoiceDto {
  @ApiProperty({
    example: 'Musterverein e.V.',
    description: 'Rechnungsempfänger (Name)',
  })
  @IsString()
  @IsNotEmpty()
  billingName: string;

  @ApiProperty({ example: 'kasse@musterverein.de' })
  @IsEmail()
  billingEmail: string;

  @ApiProperty({ type: OrderInvoiceBillingAddressDto })
  @IsDefined()
  @ValidateNested()
  @Type(() => OrderInvoiceBillingAddressDto)
  billingAddress: OrderInvoiceBillingAddressDto;

  @ApiPropertyOptional({ description: WITH_TSE_DESCRIPTION })
  @IsOptional()
  @IsBoolean()
  withTse?: boolean;
}

/** `POST …/events/:eventId/checkout` (Body optional). */
export class CreateEventCheckoutDto {
  @ApiPropertyOptional({ description: WITH_TSE_DESCRIPTION })
  @IsOptional()
  @IsBoolean()
  withTse?: boolean;
}

/** `POST /admin/events/:id/waive` (Body optional). */
export class WaiveEventDto {
  @ApiPropertyOptional({ description: WITH_TSE_DESCRIPTION })
  @IsOptional()
  @IsBoolean()
  withTse?: boolean;

  @ApiPropertyOptional({
    description:
      'Fehlen Pflichtangaben (400 `PURCHASE_MASTER_DATA_REQUIRED`), trotzdem erlassen. Nur mit `overrideReason` (protokolliert als `event_master_data_override`).',
  })
  @IsOptional()
  @IsBoolean()
  overrideMasterData?: boolean;

  @ApiPropertyOptional({ example: 'Angaben kommen per Mail nach' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  overrideReason?: string;
}

/**
 * `PUT /organizations/:organizationId/purchase-master-data`: Pflichtangaben
 * vor dem Kauf. Schreibt Steuerangaben (`settings.legalName`, `taxNumber`,
 * `vatId`), die Rechnungsanschrift und — falls noch leer — die Anschrift der
 * Organisation (Reiter „Kontakt“).
 */
export class PurchaseMasterDataDto {
  @ApiProperty({
    example: 'Musterverein e.V.',
    description: 'Offizieller Name (wie im Vereinsregister)',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  legalName: string;

  @ApiProperty({ example: 'Musterstraße 1' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  street: string;

  @ApiProperty({ example: '12345' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  zip: string;

  @ApiProperty({ example: 'Musterstadt' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city: string;

  @ApiPropertyOptional({
    example: '12/345/67890',
    description:
      'Steuernummer (Deutschland: 10/11 Ziffern im Länderformat mit `taxState` oder 13 Ziffern im ELSTER-Format, daraus ergibt sich das Bundesland). Leerer Text löscht sie.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  taxNumber?: string;

  @ApiPropertyOptional({
    example: 'BW',
    nullable: true,
    description:
      'Bundesland der Steuernummer (`BW`, `BY`, `BE`, `BB`, `HB`, `HH`, `HE`, `MV`, `NI`, `NW`, `RP`, `SL`, `SN`, `ST`, `SH`, `TH`). Beim 13-stelligen Format automatisch.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2)
  taxState?: string | null;

  @ApiPropertyOptional({
    example: 'DE123456789-00001',
    description:
      'Wirtschafts-Identifikationsnummer (§ 139c AO), optional: DE + 9 Ziffern + „-“ + 5 Ziffern. Leerer Text löscht sie.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  wIdNr?: string;

  @ApiPropertyOptional({
    example: 'DE123456789',
    description:
      'USt-IdNr. (DE + 9 Ziffern); Organisationen in der Schweiz: MWST-Nummer `CHE-123.456.789 MWST` (auch `TVA`/`IVA`), gespeichert in dieser Form. Leerer Text löscht sie.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  vatId?: string;

  @ApiPropertyOptional({
    description:
      'Auftrag zur Übermittlung der Mitteilung nach § 146a Abs. 4 AO erteilen (`true`, mit `transmissionMandateVersion`). Wird als Nachweis gespeichert (wer, wann, IP, Browser, Fassung).',
  })
  @IsOptional()
  @IsBoolean()
  transmissionMandate?: boolean;

  @ApiPropertyOptional({
    example: '2026-11-30',
    description: 'Fassung des bestätigten Auftragstextes (`mandate.version`).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  transmissionMandateVersion?: string;

  @ApiPropertyOptional({
    description:
      'Veranstaltung des Kaufdialogs: zusammen mit `venue` wird ihr Festort gespeichert; beim Auftrag zur Übermittlung mitprotokolliert.',
  })
  @IsOptional()
  @IsUUID()
  eventId?: string;

  @ApiPropertyOptional({
    type: EventVenueDto,
    nullable: true,
    description:
      'Nur mit `eventId`: abweichender Festort der Veranstaltung; `null` = an der Anschrift der Organisation; fehlt = unverändert.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @ValidateNested()
  @Type(() => EventVenueDto)
  venue?: EventVenueDto | null;
}

/**
 * `POST /admin/events/:id/dates` (Support): Beginn/Ende verschieben, obwohl
 * das Verkaufsfenster schon begonnen hat. Grund Pflicht, protokolliert als
 * `event_dates_override`; die bezahlte Dauer gilt weiter.
 */
export class MoveEventDatesDto {
  @ApiPropertyOptional({ example: '2026-11-21T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-11-22T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiProperty({ example: 'Fest wegen Unwetter um eine Woche verschoben' })
  @IsString()
  @MaxLength(500)
  reason: string;
}
