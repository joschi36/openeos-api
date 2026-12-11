import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { normalizeCountry } from '../../common/constants/countries';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import type { User } from '../../database/entities';
import {
  AdminAction,
  AdminAuditLog,
  type AuditLogDetails,
} from '../../database/entities/admin-audit-log.entity';
import {
  TAX_LABEL_KEYS,
  TaxRate,
  type TaxLabelKey,
} from '../../database/entities/tax-rate.entity';
import { localDate } from './tax-rates.service';

export interface AdminClientInfo {
  ipAddress?: string;
  userAgent?: string;
}

const ADMIN_TIMEZONE = 'Europe/Berlin';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function invalid(message: string): BadRequestException {
  return new BadRequestException({
    code: ErrorCodes.VALIDATION_ERROR,
    reason: ErrorReasons.TAX_RATE_INVALID,
    message,
  });
}

function checkDate(value: unknown, name: string): string {
  if (
    typeof value !== 'string' ||
    !DATE.test(value) ||
    Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  ) {
    throw invalid(`${name} muss ein Datum im Format JJJJ-MM-TT sein.`);
  }
  return value;
}

/**
 * Pflege der Steuersaetze durch Super-Admins: auflisten, Nachfolger anlegen,
 * beenden. Bestehende Saetze werden nie bearbeitet oder geloescht, weil
 * Belege auf sie verweisen.
 */
@Injectable()
export class TaxRatesAdminService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  list(): Promise<TaxRate[]> {
    return this.dataSource.getRepository(TaxRate).find({
      order: { country: 'ASC', labelKey: 'ASC', validFrom: 'ASC' },
    });
  }

  /**
   * Legt einen Satz an. Gibt es für Land und Label schon einen Satz (offen
   * oder beendet), wird nie implizit etwas beendet: der Aufruf muss genau
   * eines von `replacesId` (Satz, der abgelöst wird; ein offener endet am
   * `validFrom` des neuen, ein schon beendeter muss davor enden) oder
   * `replacesNone` (paralleler Satz, nichts wird beendet) angeben. Nur
   * `replacesId` wird gespeichert und vom Nachfolge-Job verfolgt. Gibt es
   * noch keinen Satz, ist keines von beiden nötig. Ein `validFrom` in der
   * Vergangenheit ist nicht erlaubt, weil Artikel dann rückwirkend
   * umgestellt würden.
   */
  async create(
    input: {
      country: string;
      rate: number;
      labelKey: TaxLabelKey;
      validFrom: string;
      replacesId?: string;
      replacesNone?: boolean;
    },
    admin: User,
    client: AdminClientInfo = {},
  ): Promise<TaxRate> {
    const country = normalizeCountry(input.country);
    if (!country) throw invalid('Bitte ein gültiges Land angeben.');
    if (!TAX_LABEL_KEYS.includes(input.labelKey)) {
      throw invalid('Unbekannte Beschriftung des Steuersatzes.');
    }
    const rate = Number(input.rate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw invalid('Der Steuersatz muss zwischen 0 und 100 liegen.');
    }
    const validFrom = checkDate(input.validFrom, 'validFrom');
    if (validFrom < localDate(new Date(), ADMIN_TIMEZONE)) {
      throw invalid('validFrom darf nicht in der Vergangenheit liegen.');
    }
    const replacesNone = input.replacesNone === true;
    if (input.replacesId && replacesNone) {
      throw invalid('replacesId und replacesNone schließen sich aus.');
    }

    return this.dataSource.transaction(async (manager) => {
      const rows = await manager.find(TaxRate, {
        where: { country, labelKey: input.labelKey },
        order: { validFrom: 'ASC' },
      });
      let replaced: TaxRate | null = null;
      if (rows.length > 0 && !input.replacesId && !replacesNone) {
        throw invalid(
          'Für dieses Land und Label gibt es schon Sätze – bitte replacesId (abgelöster Satz) oder replacesNone: true (paralleler Satz, nichts wird beendet) angeben.',
        );
      }
      if (input.replacesId) {
        replaced = rows.find((r) => r.id === input.replacesId) ?? null;
        if (!replaced) {
          throw invalid(
            'replacesId ist kein Satz dieses Landes mit diesem Label.',
          );
        }
        if (rows.some((r) => r.replacesId === replaced!.id)) {
          throw invalid('Dieser Satz hat schon einen Nachfolger.');
        }
        if (replaced.validTo == null) {
          if (String(replaced.validFrom) >= validFrom) {
            throw invalid(
              'validFrom muss nach dem Beginn des abgelösten Satzes liegen.',
            );
          }
        } else if (validFrom < String(replaced.validTo)) {
          throw invalid(
            'validFrom darf nicht vor dem Ende des abgelösten Satzes liegen.',
          );
        }
      }
      const open = replaced && replaced.validTo == null ? replaced : null;
      const latest = rows[rows.length - 1];
      if (!replaced && latest?.validTo && validFrom < String(latest.validTo)) {
        throw invalid(
          'validFrom darf sich nicht mit dem bisherigen Satz überschneiden.',
        );
      }
      if (open) {
        await manager.update(TaxRate, open.id, { validTo: validFrom });
      }
      const created = await manager.save(TaxRate, {
        country,
        rate,
        labelKey: input.labelKey,
        validFrom,
        validTo: null,
        replacesId: replaced?.id ?? null,
      });
      await this.audit(
        manager,
        AdminAction.TAX_RATE_CREATED,
        created.id,
        {
          after: {
            country,
            rate,
            labelKey: input.labelKey,
            validFrom,
            replacesId: replaced?.id ?? null,
          },
          closed: open ? { id: open.id, validTo: validFrom } : null,
        },
        admin,
        client,
      );
      return created;
    });
  }

  /** Beendet einen offenen Satz zum Kalendertag `validTo` (ausschliesslich). */
  async close(
    id: string,
    input: { validTo: string },
    admin: User,
    client: AdminClientInfo = {},
  ): Promise<TaxRate> {
    const validTo = checkDate(input.validTo, 'validTo');
    return this.dataSource.transaction(async (manager) => {
      const row = await manager.findOne(TaxRate, { where: { id } });
      if (!row) {
        throw new NotFoundException({
          code: ErrorCodes.NOT_FOUND,
          reason: ErrorReasons.TAX_RATE_NOT_FOUND,
          message: 'Steuersatz nicht gefunden',
        });
      }
      if (row.validTo != null)
        throw invalid('Der Steuersatz ist schon beendet.');
      if (validTo <= String(row.validFrom)) {
        throw invalid('validTo muss nach dem Beginn des Satzes liegen.');
      }
      if (validTo < localDate(new Date(), ADMIN_TIMEZONE)) {
        throw invalid('validTo darf nicht in der Vergangenheit liegen.');
      }
      await manager.update(TaxRate, id, { validTo });
      await this.audit(
        manager,
        AdminAction.TAX_RATE_CLOSED,
        id,
        { before: { validTo: null }, after: { validTo } },
        admin,
        client,
      );
      return { ...row, validTo };
    });
  }

  private async audit(
    manager: { insert: DataSource['manager']['insert'] },
    action: AdminAction,
    resourceId: string,
    details: AuditLogDetails,
    admin: User,
    client: AdminClientInfo,
  ): Promise<void> {
    await manager.insert(AdminAuditLog, {
      adminUserId: admin.id,
      organizationId: null,
      action,
      resourceType: 'tax_rate',
      resourceId,
      details: details as QueryDeepPartialEntity<AuditLogDetails>,
      reason: null,
      ipAddress: (client.ipAddress || '0.0.0.0').slice(0, 45),
      userAgent: client.userAgent?.slice(0, 500) ?? null,
    });
  }
}
