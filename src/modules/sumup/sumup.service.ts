import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventPhaseService } from '../events/event-phase.service';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import type SumUp from '@sumup/sdk';
import {
  Event,
  Organization,
  User,
  UserOrganization,
} from '../../database/entities';
import { EventStatus } from '../../database/entities/event.entity';
import {
  assertSumUpAllowedInMode,
  currentEventStatus,
} from '../../common/utils/sumup-test-mode.util';
import { OrganizationRole } from '../../database/entities/user-organization.entity';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import { SumUpApiService, type SumUpOnlineCheckout } from './sumup-api.service';
import type { SumUpCredentials } from './interfaces/sumup.interfaces';
import { assertOnStep, currencyOf, orgCurrency } from '../../common/currency';
import { assertIntegrationEnabled } from '../integrations/integration-catalog';
import {
  OPERATING_MODE_SELECT,
  assertPaymentsAllowed,
} from '../../common/utils/operating-mode.util';

/** Neben den Zugangsdaten: die Waehrung der Organisation. */
interface OrganizationCurrencyInfo {
  /** Waehrungscode der Organisation (Register; EUR, wenn nicht gesetzt). */
  currency: string;
}

@Injectable()
export class SumUpService {
  private readonly logger = new Logger(SumUpService.name);

  constructor(
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
    @InjectRepository(UserOrganization)
    private readonly userOrganizationRepository: Repository<UserOrganization>,
    private readonly sumUpApiService: SumUpApiService,
    private readonly configService: ConfigService,
    @InjectRepository(Event)
    private readonly eventRepository: Repository<Event>,
    @Optional()
    private readonly eventPhaseService?: EventPhaseService,
  ) {}

  private async getCredentials(
    organizationId: string,
  ): Promise<SumUpCredentials & OrganizationCurrencyInfo> {
    const organization = await this.organizationRepository.findOne({
      where: { id: organizationId },
    });

    if (!organization) {
      throw new BadRequestException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORGANIZATION_NOT_FOUND,
        message: 'Organisation nicht gefunden',
      });
    }

    /* Jede SumUp-Funktion holt sich hier die Zugangsdaten — Kartenleser,
       Kopplung, Verbindungstest, Checkouts und der Online-Checkout der
       Bestellseite. Die Sperre an dieser Stelle trifft deshalb alle auf
       einmal und auch kuenftige. Das Speichern der Zugangsdaten laeuft
       ueber die Organisationseinstellungen und bleibt davon unberuehrt. */
    assertIntegrationEnabled(organization.settings, 'sumup');

    const apiKey =
      organization.settings?.sumup?.apiKey ||
      this.configService.get<string>('SUMUP_API_KEY');
    const merchantCode =
      organization.settings?.sumup?.merchantCode ||
      this.configService.get<string>('SUMUP_MERCHANT_CODE');

    if (!apiKey || !merchantCode) {
      throw new BadRequestException({
        code: ErrorCodes.SUMUP_NOT_CONFIGURED,
        message: 'SumUp ist nicht konfiguriert',
      });
    }

    const affiliateKey =
      organization.settings?.sumup?.affiliateKey ||
      this.configService.get<string>('SUMUP_AFFILIATE_KEY');
    const appId =
      organization.settings?.sumup?.appId ||
      this.configService.get<string>('SUMUP_APP_ID');

    return {
      apiKey,
      merchantCode,
      affiliateKey,
      appId,
      currency: orgCurrency(organization).code,
    };
  }

  /**
   * Verbindungstest beim Einrichten: Zugangsdaten pruefen (Kartenleser
   * abfragen) und die Waehrung des SumUp-Kontos mit der der Organisation
   * abgleichen — ein EUR-Konto kann in einem CHF-Verein nicht kassieren
   * (400 SUMUP_CURRENCY_MISMATCH).
   */
  async testConnection(
    organizationId: string,
    user: User,
  ): Promise<{ success: boolean }> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    await this.sumUpApiService.listReaders(
      credentials.apiKey,
      credentials.merchantCode,
    );
    await this.checkMerchantCurrency(organizationId, credentials);

    return { success: true };
  }

  /**
   * Waehrung des SumUp-Kontos holen, als `settings.sumup.merchantCurrency`
   * ablegen (die Checkliste vergleicht damit, ohne SumUp zu fragen) und mit
   * der Organisationswaehrung vergleichen. Liefert SumUp keine Waehrung,
   * wird nur gewarnt — das Verbinden scheitert nie an einem fehlenden Feld.
   */
  private async checkMerchantCurrency(
    organizationId: string,
    credentials: SumUpCredentials & OrganizationCurrencyInfo,
  ): Promise<void> {
    const merchantCurrency = await this.sumUpApiService.getMerchantCurrency(
      credentials.apiKey,
      credentials.merchantCode,
    );
    if (!merchantCurrency) {
      this.logger.warn(
        `SumUp merchant currency unknown for organization ${organizationId}; currency check skipped`,
      );
      return;
    }
    // Gezielt per jsonb_set, damit nichts anderes (etwa Zugangsdaten)
    // zurueckgeschrieben wird (vgl. OrganizationsService
    // .setIntegrationEnabled). Nur wenn die Organisation einen eigenen
    // Abschnitt `sumup` hat — Zugangsdaten allein aus der
    // Server-Konfiguration legen keinen an.
    await this.organizationRepository.query(
      `UPDATE organizations
          SET settings = jsonb_set(settings, '{sumup,merchantCurrency}', to_jsonb($2::text), true)
        WHERE id = $1 AND jsonb_typeof(settings->'sumup') = 'object'`,
      [organizationId, merchantCurrency],
    );
    if (merchantCurrency !== credentials.currency) {
      throw new BadRequestException({
        code: ErrorCodes.SUMUP_CURRENCY_MISMATCH,
        message: `Das SumUp-Konto rechnet in ${merchantCurrency}, die Organisation in ${credentials.currency}. Bitte ein SumUp-Konto in ${credentials.currency} verbinden.`,
        params: { merchantCurrency, currency: credentials.currency },
      });
    }
  }

  async listReaders(
    organizationId: string,
    user: User,
  ): Promise<SumUp.Readers.Reader[]> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    return this.sumUpApiService.listReaders(
      credentials.apiKey,
      credentials.merchantCode,
    );
  }

  async pairReader(
    organizationId: string,
    pairingCode: string,
    name: string | undefined,
    user: User,
  ): Promise<SumUp.Readers.Reader> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    this.logger.log(`Pairing SumUp reader for organization ${organizationId}`);

    return this.sumUpApiService.pairReader(
      credentials.apiKey,
      credentials.merchantCode,
      pairingCode,
      name || 'Reader',
    );
  }

  async getReaderStatus(
    organizationId: string,
    readerId: string,
    user: User,
  ): Promise<SumUp.Readers.StatusResponse> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    return this.sumUpApiService.getReaderStatus(
      credentials.apiKey,
      credentials.merchantCode,
      readerId,
    );
  }

  async updateReader(
    organizationId: string,
    readerId: string,
    name: string,
    user: User,
  ): Promise<SumUp.Readers.Reader> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    this.logger.log(
      `Updating SumUp reader ${readerId} for organization ${organizationId}`,
    );

    return this.sumUpApiService.updateReader(
      credentials.apiKey,
      credentials.merchantCode,
      readerId,
      name,
    );
  }

  async deleteReader(
    organizationId: string,
    readerId: string,
    user: User,
  ): Promise<void> {
    await this.checkPermission(organizationId, user.id, 'devices');
    const credentials = await this.getCredentials(organizationId);

    this.logger.log(
      `Deleting SumUp reader ${readerId} for organization ${organizationId}`,
    );

    await this.sumUpApiService.deleteReader(
      credentials.apiKey,
      credentials.merchantCode,
      readerId,
    );
  }

  /**
   * Kartenzahlung am Lesegeraet. Die Waehrung ist die der Organisation —
   * nie die des Aufrufers.
   */
  async initiateCheckout(
    organizationId: string,
    readerId: string,
    amount: number,
    user: User,
  ): Promise<SumUp.Readers.CreateReaderCheckoutResponse> {
    await this.checkMembership(organizationId, user.id);
    // „Nur Bons“: kein Kassieren am Lesegeraet (403 ORDER_ONLY_MODE).
    const organization = await this.organizationRepository.findOne({
      where: { id: organizationId },
      select: OPERATING_MODE_SELECT,
    });
    assertPaymentsAllowed(organization);
    // Testmodus: keine echte Kartenzahlung am Lesegeraet.
    // Auch im Zustand „Geplant“: dort bucht die Kasse Testbestellungen.
    const events = await this.eventRepository.find({
      where: {
        organizationId,
        status: In([EventStatus.ACTIVE, EventStatus.TEST]),
      },
    });
    const phase =
      this.eventPhaseService ??
      EventPhaseService.standalone(this.organizationRepository);
    const effective = await Promise.all(
      events.map(async (event) => ({
        status: (await phase.isTestModeNow(event))
          ? EventStatus.TEST
          : event.status,
      })),
    );
    assertSumUpAllowedInMode(currentEventStatus(effective));
    const credentials = await this.getCredentials(organizationId);
    const { currency } = credentials;
    // Vor dem Belasten der Karte: Betrag auf dem Schritt der Waehrung.
    assertOnStep(amount, currencyOf(currency), 'amount');

    this.logger.log(
      `Initiating SumUp checkout on reader ${readerId} for ${amount} ${currency}`,
    );

    return this.sumUpApiService.initiateCheckout(
      credentials.apiKey,
      credentials.merchantCode,
      readerId,
      {
        amount,
        currency,
        affiliateKey: credentials.affiliateKey,
        appId: credentials.appId,
      },
    );
  }

  async terminateCheckout(
    organizationId: string,
    readerId: string,
    user: User,
  ): Promise<void> {
    await this.checkMembership(organizationId, user.id);
    const credentials = await this.getCredentials(organizationId);

    this.logger.log(`Terminating SumUp checkout on reader ${readerId}`);

    await this.sumUpApiService.terminateCheckout(
      credentials.apiKey,
      credentials.merchantCode,
      readerId,
    );
  }

  /**
   * Online-Checkout der Bestellseite (QR-Bestellung am Tisch).
   * `webhookUrl` ist SumUps `return_url` — dorthin meldet SumUp den neuen
   * Stand, auch wenn der Gast nie zurueckkommt; `redirectUrl` ist die
   * Seite, auf die der Browser des Gasts nach dem Bezahlen geht.
   */
  async createOnlineCheckout(
    organizationId: string,
    amount: number,
    currency: string,
    description: string,
    urls: { redirectUrl: string; webhookUrl: string },
    checkoutReference: string,
  ): Promise<{ checkoutUrl: string; checkoutId: string }> {
    const credentials = await this.getCredentials(organizationId);

    this.logger.log(`Creating SumUp online checkout for ${amount} ${currency}`);

    const response = await this.sumUpApiService.createOnlineCheckout(
      credentials.apiKey,
      credentials.merchantCode,
      {
        amount,
        currency,
        description,
        checkoutReference,
        returnUrl: urls.webhookUrl,
        redirectUrl: urls.redirectUrl,
      },
    );

    return {
      checkoutUrl:
        response.checkoutUrl ||
        `https://pay.sumup.com/b2c/checkout/${response.id}`,
      checkoutId: response.id,
    };
  }

  /**
   * Stand eines Online-Checkouts bei SumUp. Absichtlich ohne die Sperre
   * „Integration ausgeschaltet“: ist der Gast schon belastet, muss die
   * Zahlung auch dann noch gebucht werden, wenn der Verein SumUp
   * inzwischen abgeschaltet hat. `null` ohne Zugangsdaten oder Antwort.
   */
  async getOnlineCheckout(
    organizationId: string,
    checkoutId: string,
  ): Promise<SumUpOnlineCheckout | null> {
    const organization = await this.organizationRepository.findOne({
      where: { id: organizationId },
    });
    const apiKey =
      organization?.settings?.sumup?.apiKey ||
      this.configService.get<string>('SUMUP_API_KEY');
    if (!apiKey) return null;
    return this.sumUpApiService.getOnlineCheckout(apiKey, checkoutId);
  }

  private async checkMembership(
    organizationId: string,
    userId: string,
  ): Promise<void> {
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
  }

  private async checkPermission(
    organizationId: string,
    userId: string,
    permission: 'products' | 'events' | 'devices' | 'members' | 'shiftPlans',
  ): Promise<void> {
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

    if (membership.role === OrganizationRole.ADMIN) {
      return;
    }

    if (!membership.permissions?.[permission]) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.INSUFFICIENT_PERMISSIONS,
        message: 'Keine ausreichenden Berechtigungen',
      });
    }
  }
}
