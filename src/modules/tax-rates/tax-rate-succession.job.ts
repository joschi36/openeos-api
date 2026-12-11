import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';

import { CronLockService } from '../../common/redis/cron-lock.service';
import {
  AdminAction,
  AdminAuditLog,
  SYSTEM_AUDIT_IP,
  type AuditLogDetails,
} from '../../database/entities/admin-audit-log.entity';
import { Event } from '../../database/entities/event.entity';
import { Organization } from '../../database/entities/organization.entity';
import { PfandType } from '../../database/entities/pfand-type.entity';
import { Product } from '../../database/entities/product.entity';
import {
  TAX_LABEL_KEYS,
  TaxRate,
} from '../../database/entities/tax-rate.entity';
import { TokenType } from '../../database/entities/token-type.entity';
import { DEFAULT_TIMEZONE, localDate } from './tax-rates.service';

interface Move {
  country: string;
  labelKey: string;
  from: number;
  to: number;
}

/**
 * Setzt Artikel, Pfandarten und Tokenarten auf den Nachfolgesatz, sobald
 * der Kalendertag der Organisation den `valid_from` des Nachfolgers
 * erreicht. Nur Zeilen von Organisationen im Land des Satzes, deren
 * gespeicherter Satz dem alten entspricht. Bestellpositionen bleiben
 * unveraendert (steuerlich massgeblich ist der Satz zum Verkaufszeitpunkt).
 * Wiederholbar: nach dem Wechsel trifft nichts mehr auf den alten Satz zu.
 */
@Injectable()
export class TaxRateSuccessionJob {
  private readonly logger = new Logger(TaxRateSuccessionJob.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly cronLock: CronLockService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR, { name: 'tax-rate-succession' })
  async handleCron(): Promise<void> {
    try {
      await this.cronLock.runExclusive('tax-rate-succession', () => this.run());
    } catch (error) {
      this.logger.error(
        `Tax rate succession failed: ${(error as Error).message}`,
      );
    }
  }

  async run(now: Date = new Date()): Promise<void> {
    const rates = await this.dataSource.getRepository(TaxRate).find();
    // Nur Laender mit einem deklarierten Nachfolger (`replacesId`), der
    // irgendwo auf der Welt schon gilt (spaetester Kalendertag: UTC+14).
    // Ohne solchen Satz kann `movesFor` nichts liefern — die Organisationen
    // dieser Laender werden gar nicht erst geladen.
    const latestToday = localDate(
      new Date(now.getTime() + 14 * 60 * 60 * 1000),
      'UTC',
    );
    const countries = [
      ...new Set(
        rates
          .filter(
            (r) => r.replacesId != null && String(r.validFrom) <= latestToday,
          )
          .map((r) => r.country),
      ),
    ];

    for (const country of countries) {
      const forCountry = rates.filter((r) => r.country === country);
      const orgs = await this.dataSource
        .getRepository(Organization)
        .find({ where: { country } });
      for (const org of orgs) {
        const today = localDate(
          now,
          org.settings?.timezone || DEFAULT_TIMEZONE,
        );
        const moves = this.movesFor(forCountry, today);
        if (moves.length === 0) continue;
        try {
          await this.applyToOrganization(org.id, moves);
        } catch (error) {
          this.logger.error(
            `Tax rate succession failed for organization ${org.id}: ${(error as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Je Label: Verschoben wird nur entlang ausdruecklich deklarierter
   * Nachfolger (`replacesId` des neuen Satzes). Ein beendeter Satz folgt
   * seiner Kette bis zum heute gueltigen Satz; das ist das Ziel. Satz ohne
   * deklarierten Nachfolger (parallele Saetze, Verlaengerungen, Seeds)
   * bleiben unveraendert. Ein Satz, der heute (unter irgendeinem Label)
   * gilt, bleibt, auch wenn er frueher einmal abgeloest wurde.
   */
  private movesFor(rates: TaxRate[], today: string): Move[] {
    const current = (r: TaxRate) =>
      String(r.validFrom) <= today &&
      (r.validTo == null || String(r.validTo) > today);
    const currentRates = new Set(
      rates.filter(current).map((r) => Number(r.rate)),
    );
    const moves: Move[] = [];
    for (const labelKey of TAX_LABEL_KEYS) {
      const own = rates.filter((r) => r.labelKey === labelKey);
      const seen = new Set<number>();
      for (const ended of own) {
        if (ended.validTo == null || String(ended.validTo) > today) continue;
        const from = Number(ended.rate);
        if (seen.has(from) || currentRates.has(from)) continue;
        let target: TaxRate | null = null;
        let step: TaxRate = ended;
        for (let i = 0; i < own.length && !target; i++) {
          const next = own.filter((r) => r.replacesId === step.id);
          if (next.length !== 1) break;
          step = next[0];
          if (current(step)) target = step;
        }
        if (!target) continue;
        const to = Number(target.rate);
        if (to === from) continue;
        seen.add(from);
        moves.push({ country: target.country, labelKey, from, to });
      }
    }
    return moves;
  }

  private async applyToOrganization(
    organizationId: string,
    moves: Move[],
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const events = await manager.find(Event, {
        where: { organizationId },
        select: { id: true },
        withDeleted: true,
      });
      const eventIds = events.map((e) => e.id);
      const changes: Record<string, unknown>[] = [];

      for (const { country, labelKey, from, to } of moves) {
        const products = eventIds.length
          ? ((
              await manager.update(
                Product,
                { eventId: In(eventIds), taxRate: from },
                { taxRate: to },
              )
            ).affected ?? 0)
          : 0;
        const pfandTypes =
          (
            await manager.update(
              PfandType,
              { organizationId, vatRate: from },
              { vatRate: to },
            )
          ).affected ?? 0;
        const tokenTypes =
          (
            await manager.update(
              TokenType,
              { organizationId, vatRate: from },
              { vatRate: to },
            )
          ).affected ?? 0;
        if (products + pfandTypes + tokenTypes > 0) {
          changes.push({
            country,
            labelKey,
            from,
            to,
            products,
            pfandTypes,
            tokenTypes,
          });
        }
      }

      if (changes.length === 0) return;
      await manager.insert(AdminAuditLog, {
        adminUserId: null,
        organizationId,
        action: AdminAction.TAX_RATE_SUCCEEDED,
        resourceType: 'organization',
        resourceId: organizationId,
        details: { changes } as QueryDeepPartialEntity<AuditLogDetails>,
        reason: null,
        ipAddress: SYSTEM_AUDIT_IP,
        userAgent: null,
      });
      this.logger.log(
        `Tax rates of organization ${organizationId} moved to successor rates`,
      );
    });
  }
}
