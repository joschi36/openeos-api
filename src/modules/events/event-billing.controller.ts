import {
  Controller,
  Get,
  Post,
  Put,
  Param,
  Body,
  Query,
  ParseUUIDPipe,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { clientOf } from '../legal/legal.controller';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
  ApiBody,
} from '@nestjs/swagger';
import { EventBillingService } from './event-billing.service';
import {
  EventUnlockCancellationService,
  toCancellationSummary,
} from './event-unlock-cancellation.service';
import {
  CreateEventCheckoutDto,
  OrderInvoiceDto,
  PurchaseMasterDataDto,
} from './dto';
import { CurrentUser } from '../../common/decorators';
import { User } from '../../database/entities';
import { SaasOnly } from '../../common/decorators/saas-only.decorator';

@ApiTags('Event Billing')
@ApiBearerAuth('JWT-auth')
@SaasOnly()
@Controller('organizations/:organizationId')
export class EventBillingController {
  constructor(
    private readonly eventBillingService: EventBillingService,
    private readonly cancellationService: EventUnlockCancellationService,
  ) {}

  @Get('event-price-preview')
  @ApiOperation({
    summary: 'What an event over this period would cost, before creating it',
    description:
      'Same calculation as the real price, so the preview cannot disagree ' +
      'with the invoice. Dates as YYYY-MM-DD; end defaults to start.',
  })
  @ApiQuery({ name: 'start', required: true, description: 'JJJJ-MM-TT' })
  @ApiQuery({ name: 'end', required: false, description: 'JJJJ-MM-TT' })
  async previewPrice(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query('start') start: string,
    @Query('end') end: string | undefined,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.previewPrice(
      organizationId,
      start,
      end,
      user,
    );
    return { data };
  }

  @Get('events/:eventId/billing')
  @ApiOperation({
    summary: 'Preis, Rabatt und Freischaltungsstatus einer Veranstaltung',
  })
  async getBillingInfo(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.getBillingInfo(
      organizationId,
      eventId,
      user,
    );
    return { data };
  }

  @Put('purchase-master-data')
  @ApiOperation({
    summary: 'Pflichtangaben vor dem Kauf speichern (Admins)',
    description:
      'Offizieller Name (`settings.legalName`), Rechnungsanschrift (`billingAddress`) und optional Steuernummer mit Bundesland, USt-IdNr. und W-IdNr. ' +
      '(`settings.taxNumber`/`taxState`/`vatId`/`wIdNr`, Format DE geprüft, MWST-Nummer bei Organisationen in der Schweiz im Format `CHE-123.456.789 MWST`: 400 `TAX_ID_INVALID` mit `params.field`; beim 13-stelligen ELSTER-Format wird das Bundesland abgeleitet). ' +
      'Mit `eventId` + `venue` zusätzlich der Festort der Veranstaltung (Betriebsstätte, `null` = Anschrift der Organisation), mit `transmissionMandate: true` + `transmissionMandateVersion` der Auftrag zur Übermittlung der Mitteilung nach § 146a Abs. 4 AO (Nachweis mit IP und Browser). ' +
      'Ist die Anschrift der Organisation (Kontakt) noch leer, wird sie mit der Rechnungsanschrift gefüllt. ' +
      'Antwort: der neue Stand wie `masterData` in `GET …/events/:eventId/billing`.',
  })
  async savePurchaseMasterData(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Body() dto: PurchaseMasterDataDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    const data = await this.eventBillingService.savePurchaseMasterData(
      organizationId,
      dto,
      user,
      clientOf(request),
    );
    return { data };
  }

  @Post('events/:eventId/order-invoice')
  @ApiOperation({
    summary:
      'Veranstaltung kostenpflichtig auf Rechnung bestellen (Kauf auf Rechnung)',
    description:
      'Fehlen Pflichtangaben (offizieller Name, Rechnungsanschrift; bei Cloud-TSE in DE Steuernummer mit Bundesland und Auftrag zur Übermittlung, sonst Steuernummer/USt-IdNr.), ' +
      '400 `PURCHASE_MASTER_DATA_REQUIRED` mit `params.missing`. Die Anschrift aus dem Formular zählt mit.',
  })
  async orderInvoice(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: OrderInvoiceDto,
    @CurrentUser() user: User,
  ) {
    const event = await this.eventBillingService.orderInvoice(
      organizationId,
      eventId,
      dto,
      user,
    );
    return { data: event };
  }

  @Post('events/:eventId/checkout')
  @ApiOperation({
    summary: 'Stripe-Zahlungsseite für die Freischaltung anlegen',
    description:
      'Deutschland mit Cloud-TSE (`tse.offer` in GET …/billing): bei „Alle Funktionen“ gehört die TSE immer dazu, ' +
      'Bestandsorganisationen antworten mit `withTse`. Nach der Zahlung schaltet der Server die Integration `tse` ' +
      'automatisch ein; die TSE wird am ersten Veranstaltungstag angelegt (sofort, wenn die Veranstaltung schon läuft). ' +
      'Mit `TSE_EVENT_SURCHARGE_EUR` > 0 kommt eine Position „Cloud-TSE“ je Veranstaltung dazu. ' +
      'Fehlen Pflichtangaben (`masterData` in GET …/billing): 400 `PURCHASE_MASTER_DATA_REQUIRED` mit `params.missing` ' +
      '(`legalName`, `street`, `zip`, `city`, `taxNumber`, `taxState`, `vatId`, `transmissionMandate`). ' +
      'Deutschland mit Cloud-TSE: Steuernummer Pflicht (USt-IdNr. ersetzt sie nicht), im Länderformat mit Bundesland; Auftrag zur Übermittlung erteilt (nie erteilt oder widerrufen → `transmissionMandate` fehlt, der Kauf fragt erneut).',
  })
  @ApiBody({ type: CreateEventCheckoutDto, required: false })
  async createCheckout(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() dto: CreateEventCheckoutDto,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.createStripeCheckout(
      organizationId,
      eventId,
      user,
      { withTse: dto?.withTse },
    );
    return { data };
  }

  @Post('events/:eventId/billing/sync')
  @ApiOperation({
    summary:
      'Nach der Rückkehr aus dem Stripe-Checkout den Zahlungsstand abgleichen',
  })
  async syncPayment(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.syncStripePayment(
      organizationId,
      eventId,
      user,
    );
    return { data };
  }

  @Post('events/:eventId/billing/cancel')
  @ApiOperation({
    summary: 'Freischaltung kostenlos stornieren (bis 7 Tage vor Beginn)',
    description:
      'Nur Administratoren der Organisation und nur ohne echte Bestellungen. ' +
      'Stripe-Zahlungen werden voll erstattet (mit Stornorechnung, wenn eine ' +
      'Rechnung erzeugt wurde); die Veranstaltung faellt in den Testmodus ' +
      'zurueck. Wiederholte Aufrufe liefern die bestehende Stornierung. ' +
      'Fehler: EVENT_CANCELLATION_DEADLINE_PASSED, EVENT_HAS_ORDERS, ' +
      'EVENT_NOT_PAID, REFUND_FAILED.',
  })
  async cancelUnlock(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @CurrentUser() user: User,
  ) {
    const cancellation = await this.cancellationService.cancelForOrganization(
      organizationId,
      eventId,
      user,
    );
    const billing = await this.eventBillingService.getBillingInfo(
      organizationId,
      eventId,
      user,
    );
    return {
      data: { cancellation: toCancellationSummary(cancellation), billing },
    };
  }

  @Get('billing/invoices')
  @ApiOperation({
    summary: 'Von Stripe ausgestellte Rechnungen der Organisation',
  })
  async listInvoices(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.listInvoices(
      organizationId,
      user,
    );
    return { data };
  }

  @Get('billing/invoices/:invoiceId/pdf')
  @ApiOperation({ summary: 'Rechnungs-PDF herunterladen' })
  async downloadInvoicePdf(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('invoiceId') invoiceId: string,
    @CurrentUser() user: User,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { filename, content } = await this.eventBillingService.getInvoicePdf(
      organizationId,
      invoiceId,
      user,
    );

    // Die Rechnungsnummer kommt von Stripe und ist unbedenklich; entschärft
    // wird sie trotzdem, damit ein Sonderzeichen den Content-Disposition-
    // Header nicht zerlegen kann.
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeName}"`,
    });

    return new StreamableFile(content);
  }

  @Get('billing/company-search')
  @ApiOperation({
    summary: 'Firmensuche (openregister.de) für das Kauf-auf-Rechnung-Formular',
  })
  async companySearch(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Query('q') q: string,
    @CurrentUser() user: User,
  ) {
    const data = await this.eventBillingService.companySearch(
      organizationId,
      q,
      user,
    );
    return { data };
  }
}
