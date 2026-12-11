import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Organization, User } from '../../../database/entities';
import {
  AdminAction,
  AdminAuditLog,
} from '../../../database/entities/admin-audit-log.entity';
import { OrganizationCashPolicyChange } from '../../../database/entities/organization-cash-policy-change.entity';
import { OrganizationRole } from '../../../database/entities/user-organization.entity';
import {
  ErrorCodes,
  ErrorReasons,
} from '../../../common/constants/error-codes';
import { normalizeCountry } from '../../../common/constants/countries';
import {
  allowedCurrencies,
  defaultCurrency,
  eurOnlyCountry,
} from '../../../common/currency';
import { GatewayService } from '../../gateway/gateway.service';
import { OrganizationsService } from '../organizations.service';
import {
  recordCountryChange,
  writeCountry,
  writeCurrency,
  writeCurrencyOverride,
  type ClientInfo,
} from './country.writes';

export type CountryHistoryItem = Pick<
  OrganizationCashPolicyChange,
  | 'id'
  | 'createdAt'
  | 'fromValue'
  | 'toValue'
  | 'reason'
  | 'bySupport'
  | 'changedByName'
>;

/**
 * Waehrung nach einem Landwechsel: die mitgeschickte; sonst die jetzige,
 * wenn sie zum Land passt oder ein Super-Admin sie bewusst abweichend
 * gesetzt hat — das gilt nie fuer Deutschland (`eurOnlyCountry`). Sonst
 * `undefined`: die passende Waehrung fehlt.
 */
export function currencyForCountry(
  country: string,
  state: { currency: string; currencyOverride: boolean },
  requested?: string,
): string | undefined {
  if (requested !== undefined) return requested;
  if (allowedCurrencies(country).includes(state.currency)) {
    return state.currency;
  }
  if (state.currencyOverride && !eurOnlyCountry(country)) {
    return state.currency;
  }
  return undefined;
}

/** Weicht die Waehrung vom Land ab (Merker `currencyOverride`)? */
function overrideFor(country: string, currency: string): boolean {
  return !allowedCurrencies(country).includes(currency);
}

function currencyLocked(currency: string, country: string): ConflictException {
  return new ConflictException({
    code: ErrorCodes.CONFLICT,
    reason: ErrorReasons.CURRENCY_LOCKED,
    message:
      'Die Währung lässt sich nicht mehr ändern, weil schon Geld bewegt wurde.',
    params: { currency, country },
  });
}

function invalidCountry(): BadRequestException {
  return new BadRequestException({
    code: ErrorCodes.VALIDATION_ERROR,
    reason: ErrorReasons.COUNTRY_INVALID,
    message: 'Bitte wähle ein Land aus der Liste.',
  });
}

/**
 * Land einer Organisation (`organizations.country`), Grundlage fuer die
 * waehlbaren Betriebsarten (operating-mode.util.ts).
 *
 * - Neue Organisationen bringen das Land beim Anlegen mit.
 * - Bestandsorganisationen ohne Land setzen es genau einmal selbst.
 * - Danach aendert es nur der Support, mit Grund (Admin-Protokoll).
 */
@Injectable()
export class CountryService {
  private readonly logger = new Logger(CountryService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly organizationsService: OrganizationsService,
    private readonly gatewayService: GatewayService,
  ) {}

  private async lockCountry(
    manager: EntityManager,
    organizationId: string,
  ): Promise<{
    country: string | null;
    currency: string;
    currencyOverride: boolean;
  }> {
    const [row] = await manager.query<
      { country: string | null; settings: Record<string, unknown> | null }[]
    >(
      `SELECT country, settings FROM organizations
        WHERE id = $1 AND deleted_at IS NULL
        FOR UPDATE`,
      [organizationId],
    );
    if (!row) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.ORGANIZATION_NOT_FOUND,
        message: 'Organisation nicht gefunden',
      });
    }
    const currency = row.settings?.currency;
    return {
      country: row.country,
      currency: typeof currency === 'string' ? currency : 'EUR',
      currencyOverride: row.settings?.currencyOverride === true,
    };
  }

  private currencyNotAllowed(
    country: string,
    currency: string,
  ): BadRequestException {
    return new BadRequestException({
      code: ErrorCodes.VALIDATION_ERROR,
      reason: ErrorReasons.CURRENCY_NOT_ALLOWED,
      message:
        'Die Währung der Organisation passt nicht zum Land. Bitte die passende Währung mitschicken.',
      params: { currency, country, allowed: allowedCurrencies(country) },
    });
  }

  /** Verlauf des Landes, neueste zuerst. Ohne Pruefung des Zugriffs. */
  history(organizationId: string): Promise<CountryHistoryItem[]> {
    return this.dataSource.getRepository(OrganizationCashPolicyChange).find({
      where: { organizationId, kind: 'country' },
      select: {
        id: true,
        createdAt: true,
        fromValue: true,
        toValue: true,
        reason: true,
        bySupport: true,
        changedByName: true,
      },
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  /**
   * Land einmalig setzen (Admins der Organisation). Steht schon eins, 403
   * COUNTRY_ALREADY_SET — aendern kann es dann nur der Support.
   */
  async setCountryOnce(
    organizationId: string,
    country: string,
    user: User,
    client: ClientInfo = {},
  ): Promise<{ country: string }> {
    const code = normalizeCountry(country);
    if (!code) throw invalidCountry();
    const organization = await this.organizationsService.findOne(
      organizationId,
      user,
    );
    await this.organizationsService.checkRole(
      organization.id,
      user,
      OrganizationRole.ADMIN,
    );
    await this.dataSource.transaction(async (manager) => {
      const { country: current, ...currencyState } = await this.lockCountry(
        manager,
        organization.id,
      );
      if (current) {
        throw new ForbiddenException({
          code: ErrorCodes.FORBIDDEN,
          reason: ErrorReasons.COUNTRY_ALREADY_SET,
          message:
            'Das Land deiner Organisation ist schon festgelegt. Ändern kann es nur der OpenEOS-Support.',
          params: { country: current },
        });
      }
      // Die Waehrung folgt dem Land (Deutschland immer EUR, auch mit
      // altem Ausnahme-Merker). Nach Geldbewegung ist sie gesperrt; dann
      // bleibt auch das Land ungesetzt.
      const target =
        currencyForCountry(code, currencyState) ?? defaultCurrency(code);
      const changeCurrency = currencyState.currency !== target;
      if (
        changeCurrency &&
        (await this.organizationsService.hasMoneyMovement(
          organization.id,
          manager,
        ))
      ) {
        throw currencyLocked(currencyState.currency, code);
      }
      await writeCountry(manager, organization.id, code);
      if (changeCurrency) {
        await writeCurrency(manager, organization.id, target);
      }
      const override = overrideFor(code, target);
      if (override !== currencyState.currencyOverride) {
        await writeCurrencyOverride(manager, organization.id, override);
      }
      await recordCountryChange(manager, {
        organizationId: organization.id,
        fromValue: null,
        toValue: code,
        user,
        client,
      });
    });
    this.logger.log(
      `Country of organization ${organization.id} set to ${code} by user ${user.id}`,
    );
    this.gatewayService.notifyOrganizationSettingsUpdated(organization.id);
    return { country: code };
  }

  /**
   * Land aendern (nur Support, mit Grund, im Admin-Protokoll). Die Waehrung
   * muss danach zum Land passen: die jetzige, die mitgeschickte oder —
   * ausserhalb Deutschlands — eine bewusst gesetzte Ausnahme. Aendert sich
   * die Waehrung nach Geldbewegung, nur mit `confirmMoneyMoved` (sonst 409
   * CURRENCY_LOCKED). Der Merker `currencyOverride` folgt dem Ergebnis.
   */
  async adminSetCountry(
    organizationId: string,
    country: string,
    reason: string,
    admin: User,
    client: ClientInfo = {},
    currency?: string,
    confirmMoneyMoved = false,
  ): Promise<{ country: string }> {
    const code = normalizeCountry(country);
    if (!code) throw invalidCountry();
    const trimmed = reason.trim();
    if (currency !== undefined && !allowedCurrencies(code).includes(currency)) {
      throw this.currencyNotAllowed(code, currency);
    }
    await this.dataSource.transaction(async (manager) => {
      const { country: current, ...currencyState } = await this.lockCountry(
        manager,
        organizationId,
      );
      if (current === code) {
        throw new BadRequestException({
          code: ErrorCodes.VALIDATION_ERROR,
          reason: ErrorReasons.COUNTRY_UNCHANGED,
          message: 'Die Organisation hat dieses Land schon.',
          params: { country: code },
        });
      }
      // Das Land darf nur wechseln, wenn die Waehrung dazu passt: entweder
      // die jetzige passt schon (oder ein Super-Admin hat sie ausserhalb
      // Deutschlands bewusst abweichend gesetzt), oder der Aufruf bringt die
      // passende mit.
      const next = currencyForCountry(code, currencyState, currency);
      if (next === undefined) {
        throw this.currencyNotAllowed(code, currencyState.currency);
      }
      const changeCurrency = next !== currencyState.currency;
      const moneyMoved =
        changeCurrency &&
        (await this.organizationsService.hasMoneyMovement(
          organizationId,
          manager,
        ));
      if (moneyMoved && !confirmMoneyMoved) {
        throw currencyLocked(currencyState.currency, code);
      }
      const override = overrideFor(code, next);
      await writeCountry(manager, organizationId, code);
      if (changeCurrency) {
        await writeCurrency(manager, organizationId, next);
      }
      if (override !== currencyState.currencyOverride) {
        await writeCurrencyOverride(manager, organizationId, override);
      }
      await recordCountryChange(manager, {
        organizationId,
        fromValue: current,
        toValue: code,
        reason: trimmed,
        bySupport: true,
        user: admin,
        client,
      });
      await manager.insert(AdminAuditLog, {
        adminUserId: admin.id,
        organizationId,
        action: AdminAction.SET_ORGANIZATION_COUNTRY,
        resourceType: 'organization',
        resourceId: organizationId,
        details: {
          before: {
            country: current ?? undefined,
            currency: currencyState.currency,
          },
          after: {
            country: code,
            currency: next,
          },
          currencyOverride: {
            before: currencyState.currencyOverride,
            after: override,
          },
          moneyMoved,
          ...(moneyMoved ? { confirmMoneyMoved: true } : {}),
        },
        reason: trimmed,
        ipAddress: (client.ipAddress || '0.0.0.0').slice(0, 45),
        userAgent: client.userAgent?.slice(0, 500) ?? null,
      });
    });
    this.logger.log(
      `Country of organization ${organizationId} changed to ${code} by super admin ${admin.id}`,
    );
    this.gatewayService.notifyOrganizationSettingsUpdated(organizationId);
    return { country: code };
  }
}

/**
 * Anschrift fuer die Bescheinigung: `settings.address` (mit Strasse), sonst
 * die Kontaktadresse aus den Einstellungen, sonst die Rechnungsadresse.
 */
export function certificateAddress(organization: Organization): {
  street?: string;
  zip?: string;
  city?: string;
  country?: string;
} | null {
  const address = organization.settings?.address;
  if (address?.street?.trim()) return address;
  const contact = organization.settings?.contact as
    | { address?: string; zipCode?: string; city?: string }
    | undefined;
  if (contact?.address?.trim() || contact?.city?.trim()) {
    return {
      street: contact.address,
      zip: contact.zipCode,
      city: contact.city,
      country: organization.country ?? undefined,
    };
  }
  return organization.billingAddress ?? null;
}
