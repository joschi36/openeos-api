import { Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';

import {
  OrderSource,
  OrderStatus,
  PaymentStatus,
  type Order,
  type OrderItem,
} from '../../../database/entities';
import { TokenScope } from '../../api-tokens/api-scopes';
import type { QueryOrdersDto } from '../../orders/dto';
import { TseSigningService } from '../../tse/tse-signing.service';
import { OrdersService } from '../../orders/orders.service';
import type { QueryReportsDto } from '../../reports/dto';
import { ReportsService } from '../../reports/reports.service';
import { defineTool, type AgentTool } from '../agent-tool.types';
import {
  dateInput,
  iso,
  listInput,
  money,
  uuid,
  windowed,
} from '../tool-helpers';

const ORDER_ONLY_NOTE =
  'Operating mode orders_only (Nur Bons): OpenEOS takes orders but shows no prices and collects no money. There is no revenue and there are no amounts — report counts only (orders, items, quantities).';

const SECTIONS = [
  'summary',
  'net',
  'products',
  'categories',
  'hourly',
  'payments',
  'channels',
  'vat',
] as const;

/* Bestellungen ohne alles, was auf einen Gast zeigt: kein Name, keine
   Telefonnummer, keine Notizen, kein Kassierer. */
function compactItem(item: OrderItem, hidePrices = false) {
  return {
    productName: item.productName,
    categoryName: item.categoryName ?? null,
    quantity: item.quantity,
    ...(hidePrices
      ? {}
      : {
          unitPrice: money(item.unitPrice),
          totalPrice: money(item.totalPrice),
          taxRate: Number(item.taxRate ?? 0),
          deposit: money(item.depositAmount),
          // MwSt-Satz des Pfands; null = nicht steuerbar (vor 2026-11).
          depositTaxRate:
            item.depositTaxRate == null ? null : Number(item.depositTaxRate),
        }),
    status: item.status,
    options: (item.options?.selected ?? []).map((o) => o.option),
  };
}

/* „Nur Bons“ (orders_only): keine Betraege, nur Mengen. */
function compactOrder(
  order: Order & { displayStatus?: string; paymentMethods?: string[] },
  withItems: boolean,
  hidePrices = false,
) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    dailyNumber: order.dailyNumber,
    createdAt: iso(order.createdAt),
    completedAt: iso(order.completedAt),
    status: order.status,
    paymentStatus: order.paymentStatus,
    displayStatus: order.displayStatus ?? null,
    source: order.source,
    fulfillmentType: order.fulfillmentType,
    isTest: order.isTest,
    eventId: order.eventId ?? null,
    tableNumber: order.tableNumber ?? null,
    ...(hidePrices
      ? {}
      : {
          subtotal: money(order.subtotal),
          pfandTotal: money(order.pfandTotal),
          tipAmount: money(order.tipAmount),
          discountAmount: money(order.discountAmount),
          refundedAmount: money(order.refundedAmount),
          total: money(order.total),
          paymentMethods: order.paymentMethods ?? [],
        }),
    itemCount: order.items?.length ?? undefined,
    ...(withItems && order.items
      ? { items: order.items.map((i) => compactItem(i, hidePrices)) }
      : {}),
  };
}

@Injectable()
export class ReportTools {
  constructor(
    private readonly reports: ReportsService,
    private readonly orders: OrdersService,
    @Optional() private readonly tseSigning?: TseSigningService,
  ) {}

  tools(): AgentTool[] {
    return [this.salesReport(), this.listOrders(), this.getOrder()];
  }

  private salesReport() {
    return defineTool({
      name: 'get_sales_report',
      description:
        "Sales figures (in the organization's currency) for an event and/or date range: summary (revenue, orders, average receipt, Pfand, cancellations, roundingTotal = summed rounding of CHF orders to 0.05, otherwise 0), net (items revenue, refunds, tips, net), by product, by category, by hour (only hours with orders), by payment method, by channel, VAT per rate (vat: goods, Pfand sold and Pfand returned per VAT rate with contained VAT; Pfand is part of the consideration and carries the VAT rate of its Pfand type, bookings before 2026-11 without a rate count as 0 %; vatExempt organizations show no VAT; Swiss organizations: Pfand and tips are not consideration and stay out of the VAT figures — summary.pfand shows collected, refunded and net per event instead). Pick sections to keep the answer small. Needs the reports permission. " +
        'If the answer has operatingMode "orders_only" (Nur Bons), OpenEOS only takes orders, shows no prices and collects no money: the answer contains counts only (orders, items, quantities) and no amounts, net or payments sections — never talk about revenue (Umsatz).',
      inputSchema: z
        .object({
          eventId: uuid.optional(),
          startDate: dateInput.optional(),
          endDate: dateInput.optional(),
          sections: z
            .array(z.enum(SECTIONS))
            .min(1)
            .default(['summary', 'products', 'categories', 'payments']),
        })
        .strict(),
      scope: TokenScope.READ,
      mutating: false,
      handler: async (ctx, input) => {
        const query = {
          eventId: input.eventId,
          startDate: input.startDate,
          endDate: input.endDate,
        } as QueryReportsDto;
        const wants = new Set(input.sections);
        const org = ctx.organizationId;
        /* „Nur Bons“ (orders_only): OpenEOS kassiert nicht und zeigt keine
           Preise — die Antwort enthaelt nur Mengen, keine Betraege und
           keine Abschnitte `net`/`payments`. */
        const orderOnly =
          (await this.reports.getOperatingMode(org)) === 'orders_only';
        if (orderOnly) {
          wants.delete('net');
          wants.delete('payments');
          wants.delete('vat');
        }
        const out: Record<string, unknown> = orderOnly
          ? {
              filter: query,
              operatingMode: 'orders_only',
              note: ORDER_ONLY_NOTE,
            }
          : { filter: query };
        if (wants.has('summary')) {
          const s = await this.reports.getSalesReport(org, query, ctx.user);
          out.summary = orderOnly
            ? {
                orders: s.totalOrders,
                itemsSold: s.totalItemsSold,
                cancelledOrders: s.cancelledOrders,
                cancellationRatePercent: money(s.cancellationRate),
              }
            : {
                revenue: money(s.totalRevenue),
                orders: s.totalOrders,
                averageReceipt: money(s.averageOrderValue),
                itemsSold: s.totalItemsSold,
                pfandCollected: money(s.pfandCollected),
                pfandReturned: money(s.pfandReturned),
                pfandBalance: money(s.pfandBalance),
                cancelledOrders: s.cancelledOrders,
                cancellationRatePercent: money(s.cancellationRate),
                roundingTotal: money(s.roundingTotal),
                // Schweiz: Pfand ist kein Entgelt (eingenommen/ausgezahlt/offen).
                ...(s.pfand ? { pfand: s.pfand } : {}),
              };
        }
        if (wants.has('net')) {
          const n = await this.reports.getNetSalesSummary(org, query, ctx.user);
          out.net = {
            itemsRevenue: money(n.itemsRevenue),
            unassignedRefunds: money(n.unassignedRefunds),
            tips: money(n.tips),
            netRevenue: money(n.netRevenue),
          };
        }
        /** Betrag einer Zeile: Umsatz, in „Nur Bons“ gar keiner. */
        const amount = (value: number) =>
          orderOnly ? {} : { revenue: money(value) };
        if (wants.has('products')) {
          const rows = await this.reports.getProductsReport(
            org,
            query,
            ctx.user,
          );
          out.products = rows.map((r) => ({
            productId: r.productId,
            name: r.productName,
            category: r.categoryName ?? null,
            quantity: r.quantitySold,
            ...amount(r.revenue),
            ...(orderOnly ? {} : { averagePrice: money(r.averagePrice) }),
          }));
        }
        if (wants.has('categories')) {
          const rows = await this.reports.getCategoriesReport(
            org,
            query,
            ctx.user,
          );
          out.categories = rows.map((r) => ({
            categoryId: r.categoryId,
            name: r.name,
            quantity: r.quantity,
            ...amount(r.revenue),
          }));
        }
        if (wants.has('hourly')) {
          const rows = await this.reports.getHourlyReport(org, query, ctx.user);
          out.hourly = rows
            .filter((r) => r.orders > 0)
            .map((r) => ({
              date: r.date,
              hour: r.hour,
              orders: r.orders,
              ...amount(r.revenue),
            }));
        }
        if (wants.has('payments')) {
          const rows = await this.reports.getPaymentsReport(
            org,
            query,
            ctx.user,
          );
          out.payments = rows.map((r) => ({
            method: r.method,
            count: r.count,
            total: money(r.total),
            percent: money(r.percentage),
          }));
        }
        if (wants.has('vat')) {
          const v = await this.reports.getVatReport(org, query, ctx.user);
          out.vat = {
            vatExempt: v.vatExempt,
            rows: v.rows.map((r) => ({
              ratePercent: r.rate,
              goods: money(r.goods),
              pfandSold: money(r.deposits),
              pfandReturned: money(r.depositReturns),
              gross: money(r.gross),
              vat: money(r.tax),
              net: money(r.net),
            })),
            total: {
              goods: money(v.total.goods),
              pfandSold: money(v.total.deposits),
              pfandReturned: money(v.total.depositReturns),
              gross: money(v.total.gross),
              vat: money(v.total.tax),
              net: money(v.total.net),
            },
          };
        }
        if (wants.has('channels')) {
          const rows = await this.reports.getChannelsReport(
            org,
            query,
            ctx.user,
          );
          out.channels = rows.map((r) => ({
            channel: r.channel,
            orders: r.orders,
            ...amount(r.revenue),
            ...(orderOnly ? {} : { averageReceipt: money(r.avgReceipt) }),
          }));
        }
        return out;
      },
    });
  }

  private listOrders() {
    return defineTool({
      name: 'list_orders',
      description:
        "Orders (newest first), anonymised: number, time, status, totals in the organization's currency, payment methods, table; includeItems adds line items. No guest or cashier data. offset should be a multiple of limit. In operating mode orders_only (Nur Bons) there are no amounts.",
      inputSchema: z
        .object({
          eventId: uuid.optional(),
          status: z.nativeEnum(OrderStatus).optional(),
          paymentStatus: z.nativeEnum(PaymentStatus).optional(),
          source: z.nativeEnum(OrderSource).optional(),
          paymentMethod: z
            .enum(['cash', 'card', 'sumup', 'discount'])
            .optional(),
          dateFrom: dateInput.optional(),
          dateTo: dateInput.optional(),
          includeItems: z.boolean().default(false),
          ...listInput,
        })
        .strict(),
      scope: TokenScope.READ,
      mutating: false,
      handler: async (ctx, input) => {
        const { limit, offset, includeItems, ...filters } = input;
        const page = await windowed(
          (p) =>
            this.orders.findAll(ctx.organizationId, ctx.user, {
              ...p,
              ...filters,
              includeItems,
            } as QueryOrdersDto),
          offset,
          limit,
          100,
        );
        const hidePrices =
          (await this.reports.getOperatingMode(ctx.organizationId)) ===
          'orders_only';
        return {
          ...page,
          items: page.items.map((o) =>
            compactOrder(o, includeItems, hidePrices),
          ),
        };
      },
    });
  }

  private getOrder() {
    return defineTool({
      name: 'get_order',
      description:
        'One order with line items, anonymised (no guest or cashier data), plus its Cloud-TSE records (kind, status, transaction number, signature counter, times; read-only).',
      inputSchema: z.object({ orderId: uuid }).strict(),
      scope: TokenScope.READ,
      mutating: false,
      handler: async (ctx, input) => {
        const order = compactOrder(
          await this.orders.findOne(
            ctx.organizationId,
            input.orderId,
            ctx.user,
          ),
          true,
          (await this.reports.getOperatingMode(ctx.organizationId)) ===
            'orders_only',
        );
        // Cloud-TSE (nur lesend): Belege und Bestellvorgaenge ohne
        // Signaturwerte, ohne Geraete- oder Personendaten.
        const tse =
          (await this.tseSigning?.forOrder(
            input.orderId,
            ctx.organizationId,
          )) ?? [];
        return {
          ...order,
          tse: tse.map((t) => ({
            kind: t.kind,
            status: t.status,
            training: t.training,
            processType: t.processType,
            serialNumber: t.serialNumber,
            transactionNumber: t.transactionNumber,
            signatureCounter: t.signatureCounter,
            startTime: t.startTime,
            finishTime: t.finishTime,
          })),
        };
      },
    });
  }
}
