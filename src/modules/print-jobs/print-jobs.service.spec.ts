import { orgCurrency } from '../../common/currency';
import {
  PrintJob,
  PrintJobStatus,
} from '../../database/entities/print-job.entity';
import { User } from '../../database/entities/user.entity';
import { Organization } from '../../database/entities/organization.entity';
import { withPaymentLabel, withTseBlock } from './builtin-templates';
import { fakeReferenceDb } from '../../common/utils/organization-references.fake-spec';
import {
  PrintJobsService,
  sanitizeAttempts,
  sanitizePrintedAt,
} from './print-jobs.service';

type AgentEvent = ReturnType<PrintJobsService['buildAgentJobEvent']>;

const ORG = 'org-1';
const PRINTER = 'printer-1';
const AGENT_DEVICE = 'agent-1';

/**
 * Minimal repository/gateway doubles. The print-job repository keeps saved
 * jobs in memory so retry() and the reconnect replay can read back exactly
 * what createFromWorkflow()/create() persisted.
 */
function setup(operatingMode: 'orders_only' | 'cashless' | 'full' = 'full') {
  const jobs = new Map<string, PrintJob>();
  let seq = 0;

  const printJobRepository = {
    create: jest.fn((input: Partial<PrintJob>) => ({
      id: `job-${++seq}`,
      ...input,
    })),
    save: jest.fn((job: PrintJob) => {
      jobs.set(job.id, job);
      return Promise.resolve(job);
    }),
    findOne: jest.fn(({ where }: { where: { id: string } }) =>
      Promise.resolve(jobs.get(where.id) ?? null),
    ),
    update: jest.fn(() => Promise.resolve()),
  };
  const printerRepository = {
    manager: {
      findOne: jest.fn(() =>
        Promise.resolve({ id: ORG, country: 'DE', operatingMode }),
      ),
    },
    findOne: jest.fn(() =>
      Promise.resolve({
        id: PRINTER,
        organizationId: ORG,
        name: 'Küche',
        isActive: true,
        deviceId: AGENT_DEVICE,
      }),
    ),
  };
  const printTemplateRepository = {
    findOne: jest.fn(() => Promise.resolve(null)),
  };
  const userOrganizationRepository = {
    findOne: jest.fn(() => Promise.resolve({ organizationId: ORG })),
  };
  const gatewayService = {
    sendPrintJobToAgent: jest.fn(
      (_org: string, _device: string | null, _event: AgentEvent) =>
        Promise.resolve(true),
    ),
  };

  const service = new PrintJobsService(
    printJobRepository as never,
    printerRepository as never,
    printTemplateRepository as never,
    userOrganizationRepository as never,
    gatewayService as never,
  );

  /** The event the agent received for the n-th dispatch (0-based). */
  const sentEvent = (n = 0): AgentEvent =>
    gatewayService.sendPrintJobToAgent.mock.calls[n][2];

  return {
    service,
    jobs,
    printJobRepository,
    printTemplateRepository,
    gatewayService,
    sentEvent,
  };
}

const user = { id: 'user-1' } as User;

const kitchenPayload = {
  station_name: 'Grill',
  items: [{ name: 'Bratwurst', quantity: 2, notes: null, options: [] }],
};

describe('PrintJobsService — Betriebsart „Nur Bons“', () => {
  it.each([
    ['orders_only', true],
    ['cashless', false],
    ['full', false],
  ] as const)(
    '%s: every workflow job carries hide_prices = %s',
    async (mode, hidden) => {
      const { service, sentEvent } = setup(mode);
      const job = await service.createFromWorkflow(
        ORG,
        PRINTER,
        null,
        'order-1',
        1,
        kitchenPayload,
        null,
        'order_ticket',
      );
      await Promise.resolve();
      expect(sentEvent().payload).toEqual({
        ...kitchenPayload,
        hide_prices: hidden,
        currency: orgCurrency(null),
      });
      expect((job.payload.data as { hide_prices: boolean }).hide_prices).toBe(
        hidden,
      );
    },
  );
});

describe('PrintJobsService — currency in job data', () => {
  it('workflow jobs carry the CHF currency definition', async () => {
    const { service, printJobRepository, sentEvent } = setup();
    (
      service as unknown as {
        printerRepository: { manager: { findOne: jest.Mock } };
      }
    ).printerRepository.manager.findOne.mockResolvedValueOnce({
      id: ORG,
      country: 'CH',
      operatingMode: 'full',
      settings: { currency: 'CHF' },
    });
    void printJobRepository;
    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      1,
      kitchenPayload,
      null,
      'order_ticket',
    );
    await Promise.resolve();
    const data = job.payload.data as { currency: { ascii: string } };
    expect(data.currency.ascii).toBe('CHF');
    expect((sentEvent().payload as typeof data).currency.ascii).toBe('CHF');
  });

  it('workflow jobs default to EUR', async () => {
    const { service } = setup();
    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      1,
      kitchenPayload,
    );
    expect(
      (job.payload.data as { currency: { code: string } }).currency.code,
    ).toBe('EUR');
  });
});

describe('PrintJobsService template resolution', () => {
  it('dispatches a workflow kitchen ticket with the workflow default template', async () => {
    const { service, sentEvent } = setup();

    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      1,
      kitchenPayload,
      null,
      'kitchen_ticket',
    );
    await Promise.resolve();

    expect(sentEvent()).toEqual({
      jobId: job.id,
      printerId: PRINTER,
      templateName: 'kitchen_ticket',
      copies: 1,
      payload: {
        ...kitchenPayload,
        hide_prices: false,
        currency: orgCurrency(null),
      },
    });
    // Persisted so later deliveries can reproduce the same event.
    expect(job.payload.templateName).toBe('kitchen_ticket');
  });

  it('replays a queued kitchen ticket with kitchen_ticket, not receipt', async () => {
    const { service, jobs, sentEvent } = setup();

    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      1,
      kitchenPayload,
      null,
      'kitchen_ticket',
    );
    await Promise.resolve();

    // Reconnect replay (AppGateway.replayQueuedPrintJobs) builds the event
    // from the persisted job — it must equal the original dispatch.
    const replayed = service.buildAgentJobEvent(jobs.get(job.id) as PrintJob);

    expect(replayed.templateName).toBe('kitchen_ticket');
    expect(replayed).toEqual(sentEvent());
  });

  it('retries a failed kitchen ticket with the original template', async () => {
    const { service, jobs, gatewayService, sentEvent } = setup();

    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      1,
      kitchenPayload,
      null,
      'kitchen_ticket',
    );
    await Promise.resolve();
    const original = sentEvent();

    // Agent reported a failure; the job is loaded with its relations.
    const stored = jobs.get(job.id) as PrintJob;
    stored.status = PrintJobStatus.FAILED;
    stored.template = null;
    stored.printer = { deviceId: AGENT_DEVICE } as never;

    const retried = await service.retry(ORG, job.id, user);
    await Promise.resolve();

    expect(retried.status).toBe(PrintJobStatus.QUEUED);
    // Manual retries count separately from the agent's print attempts.
    expect(retried.retryCount).toBe(1);
    expect(gatewayService.sendPrintJobToAgent).toHaveBeenCalledTimes(2);
    expect(sentEvent(1).templateName).toBe('kitchen_ticket');
    expect(sentEvent(1)).toEqual(original);
  });

  it('keeps receipts on the receipt template for dispatch, replay and retry', async () => {
    const { service, jobs, sentEvent } = setup();
    const receiptPayload = {
      items: [{ name: 'Cola', quantity: 1, total: 3.5 }],
      total: 3.5,
    };

    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      null,
      'order-1',
      2,
      receiptPayload,
    );
    await Promise.resolve();

    expect(sentEvent()).toEqual({
      jobId: job.id,
      printerId: PRINTER,
      templateName: 'receipt',
      copies: 2,
      payload: {
        ...receiptPayload,
        hide_prices: false,
        currency: orgCurrency(null),
      },
    });

    const stored = jobs.get(job.id) as PrintJob;
    expect(service.buildAgentJobEvent(stored)).toEqual(sentEvent());

    stored.status = PrintJobStatus.FAILED;
    stored.template = null;
    stored.printer = { deviceId: AGENT_DEVICE } as never;
    await service.retry(ORG, job.id, user);
    await Promise.resolve();

    expect(sentEvent(1)).toEqual(sentEvent());
  });

  it('uses the custom template type when a templateId is given', async () => {
    const { service, jobs, printTemplateRepository, sentEvent } = setup();
    printTemplateRepository.findOne.mockResolvedValue({
      id: 'tpl-1',
      type: 'kitchen_ticket',
    } as never);

    const job = await service.createFromWorkflow(
      ORG,
      PRINTER,
      'tpl-1',
      'order-1',
      1,
      kitchenPayload,
      null,
      'order_ticket',
    );
    await Promise.resolve();

    expect(printTemplateRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'tpl-1', organizationId: ORG },
    });
    expect(sentEvent().templateName).toBe('kitchen_ticket');
    expect(
      service.buildAgentJobEvent(jobs.get(job.id) as PrintJob).templateName,
    ).toBe('kitchen_ticket');
  });

  it('persists the resolved template for manually created jobs too', async () => {
    const { service, jobs, sentEvent } = setup();
    const data = { orderNumber: 'B-001', items: [], total: 25.5 };

    const job = await service.create(
      ORG,
      {
        printerId: PRINTER,
        payload: { type: 'receipt', copies: 3, data },
      },
      user,
    );
    await Promise.resolve();

    expect(sentEvent()).toEqual({
      jobId: job.id,
      printerId: PRINTER,
      templateName: 'receipt',
      copies: 3,
      payload: { ...data, currency: orgCurrency(null) },
    });
    expect(service.buildAgentJobEvent(jobs.get(job.id) as PrintJob)).toEqual(
      sentEvent(),
    );
  });

  it('falls back to the loaded template, then receipt, for jobs persisted before templateName existed', () => {
    const { service } = setup();
    const legacy = {
      id: 'legacy',
      printerId: PRINTER,
      payload: { copies: 1, data: { foo: 'bar' } },
    } as unknown as PrintJob;

    expect(
      service.buildAgentJobEvent({
        ...legacy,
        template: { type: 'order_ticket' },
      } as PrintJob).templateName,
    ).toBe('order_ticket');
    expect(service.buildAgentJobEvent(legacy).templateName).toBe('receipt');
  });
});

describe('PrintJobsService.create references', () => {
  const ORDER = '40000000-0000-4000-8000-000000000001';
  const FOREIGN_ORDER = '40000000-0000-4000-8000-000000000002';
  const ITEM = '50000000-0000-4000-8000-000000000001';
  const FOREIGN_TEMPLATE = '80000000-0000-4000-8000-000000000002';

  function withReferences() {
    const context = setup();
    Object.assign(context.printJobRepository, {
      manager: fakeReferenceDb({
        orders: [
          { id: ORDER, organization_id: ORG },
          { id: FOREIGN_ORDER, organization_id: 'org-2' },
        ],
        order_items: [{ id: ITEM, order_id: FOREIGN_ORDER }],
        print_templates: [{ id: FOREIGN_TEMPLATE, organization_id: 'org-2' }],
      }),
    });
    return context;
  }
  const payload = { type: 'receipt', data: {} };

  it('accepts an order of the same organization', async () => {
    const { service, printJobRepository } = withReferences();
    await service.create(
      ORG,
      { printerId: PRINTER, orderId: ORDER, payload } as never,
      user,
    );
    expect(printJobRepository.save).toHaveBeenCalled();
  });

  it('rejects an order of another organization', async () => {
    const { service, printJobRepository } = withReferences();
    await expect(
      service.create(
        ORG,
        { printerId: PRINTER, orderId: FOREIGN_ORDER, payload } as never,
        user,
      ),
    ).rejects.toMatchObject({ response: { reason: 'ORDER_NOT_FOUND' } });
    expect(printJobRepository.save).not.toHaveBeenCalled();
  });

  it('rejects an order item that is not part of the given order', async () => {
    const { service } = withReferences();
    await expect(
      service.create(
        ORG,
        {
          printerId: PRINTER,
          orderId: ORDER,
          orderItemId: ITEM,
          payload,
        } as never,
        user,
      ),
    ).rejects.toMatchObject({ response: { reason: 'ORDER_ITEM_NOT_FOUND' } });
  });

  it('rejects a template of another organization', async () => {
    const { service } = withReferences();
    await expect(
      service.create(
        ORG,
        { printerId: PRINTER, templateId: FOREIGN_TEMPLATE, payload } as never,
        user,
      ),
    ).rejects.toMatchObject({
      response: { reason: 'PRINT_TEMPLATE_NOT_FOUND' },
    });
  });
});

describe('PrintJobsService.updateJobStatus — agent reports', () => {
  const created = new Date('2026-11-20T12:00:00Z');

  function stored(status: PrintJobStatus, extra: Partial<PrintJob> = {}) {
    const ctx = setup();
    const job = {
      id: 'job-x',
      organizationId: ORG,
      printerId: PRINTER,
      status,
      attempts: 0,
      retryCount: 0,
      error: null,
      printedAt: null,
      createdAt: created,
      ...extra,
    } as unknown as PrintJob;
    ctx.jobs.set(job.id, job);
    return { ...ctx, job };
  }

  it("stores attempts and the agent's print time on completion", async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.PRINTING, {
      error: 'PRINTER_OFFLINE: earlier attempt',
    });
    const result = await service.updateJobStatus(
      'job-x',
      PrintJobStatus.COMPLETED,
      undefined,
      ORG,
      { attempts: 2, printedAt: '2026-11-20T12:00:20Z' },
    );
    expect(result?.changed).toBe(true);
    expect(printJobRepository.update).toHaveBeenCalledWith(
      { id: 'job-x' },
      {
        status: PrintJobStatus.COMPLETED,
        error: null,
        printedAt: new Date('2026-11-20T12:00:20Z'),
        attempts: 2,
      },
    );
  });

  it('keeps the old behaviour for agents without the extra fields', async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.PRINTING);
    await service.updateJobStatus(
      'job-x',
      PrintJobStatus.COMPLETED,
      undefined,
      ORG,
    );
    const update = (
      printJobRepository.update.mock.calls[0] as unknown[]
    )[1] as Record<string, unknown>;
    expect(update).not.toHaveProperty('attempts');
    expect(update.printedAt).toBeInstanceOf(Date);
  });

  it('stores attempts of a failure', async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.PRINTING);
    await service.updateJobStatus(
      'job-x',
      PrintJobStatus.FAILED,
      'PRINTER_OFFLINE: no paper',
      ORG,
      { attempts: 4 },
    );
    expect(printJobRepository.update).toHaveBeenCalledWith(
      { id: 'job-x' },
      {
        status: PrintJobStatus.FAILED,
        error: 'PRINTER_OFFLINE: no paper',
        attempts: 4,
      },
    );
  });

  it('treats a repeated completion as a no-op (first print time stays)', async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.COMPLETED, {
      printedAt: new Date('2026-11-20T12:00:10Z'),
    });
    const result = await service.updateJobStatus(
      'job-x',
      PrintJobStatus.COMPLETED,
      undefined,
      ORG,
      { attempts: 1, printedAt: '2026-11-20T12:30:00Z' },
    );
    expect(result?.changed).toBe(false);
    expect(printJobRepository.update).not.toHaveBeenCalled();
  });

  it('never lets a late failure overwrite a completion', async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.COMPLETED);
    const result = await service.updateJobStatus(
      'job-x',
      PrintJobStatus.FAILED,
      'TIMEOUT: late',
      ORG,
    );
    expect(result?.changed).toBe(false);
    expect(printJobRepository.update).not.toHaveBeenCalled();
  });

  it('lets a completion win over an earlier failure', async () => {
    const { service, printJobRepository } = stored(PrintJobStatus.FAILED);
    const result = await service.updateJobStatus(
      'job-x',
      PrintJobStatus.COMPLETED,
      undefined,
      ORG,
    );
    expect(result?.changed).toBe(true);
    expect(printJobRepository.update).toHaveBeenCalled();
  });
});

describe('sanitizeAttempts / sanitizePrintedAt', () => {
  it('accepts non-negative integers, caps absurd values', () => {
    expect(sanitizeAttempts(3)).toBe(3);
    expect(sanitizeAttempts(0)).toBe(0);
    expect(sanitizeAttempts(2.7)).toBe(2);
    expect(sanitizeAttempts(10 ** 9)).toBe(1000);
    for (const bad of [undefined, null, -1, '3', NaN, Infinity]) {
      expect(sanitizeAttempts(bad)).toBeNull();
    }
  });

  it('uses the agent time only if plausible', () => {
    const now = new Date('2026-11-20T12:10:00Z');
    const created = new Date('2026-11-20T12:00:00Z');
    expect(sanitizePrintedAt('2026-11-20T12:05:00Z', created, now)).toEqual(
      new Date('2026-11-20T12:05:00Z'),
    );
    // Small clock skew either way is fine.
    expect(sanitizePrintedAt('2026-11-20T12:12:00Z', created, now)).toEqual(
      new Date('2026-11-20T12:12:00Z'),
    );
    for (const bad of [
      undefined,
      '',
      'yesterday',
      42,
      '2026-11-21T12:00:00Z', // far future
      '2026-11-19T12:00:00Z', // long before the job existed
    ]) {
      expect(sanitizePrintedAt(bad, created, now)).toBe(now);
    }
  });
});

describe('PrintJobsService.retry — limit', () => {
  it("counts manual retries, not the agent's print attempts", async () => {
    const { service, jobs } = setup();
    jobs.set('job-r', {
      id: 'job-r',
      organizationId: ORG,
      printerId: PRINTER,
      status: PrintJobStatus.FAILED,
      attempts: 4, // agent tried four times
      retryCount: 0,
      payload: { type: 'kitchen', data: {} },
      printer: { deviceId: AGENT_DEVICE },
    } as unknown as PrintJob);

    const retried = await service.retry(ORG, 'job-r', user);
    expect(retried.retryCount).toBe(1);
    expect(retried.attempts).toBe(4);

    const exhausted = jobs.get('job-r') as PrintJob;
    exhausted.status = PrintJobStatus.FAILED;
    exhausted.retryCount = 3;
    const error: unknown = await service
      .retry(ORG, 'job-r', user)
      .catch((e: unknown) => e);
    expect(
      (error as { getResponse: () => { params: unknown } }).getResponse()
        .params,
    ).toEqual({ max: 3 });
  });
});

/*
 * Finding 3 (Review #224): Vorlagen fuer die Agenten. Eigene Vorlagen einer
 * EUR-Organisation gehen wie bisher hinaus, nur CHF wird angepasst.
 */
describe('PrintJobsService.agentTemplates', () => {
  const designed = {
    type: 'receipt',
    template: {
      generatedTemplate:
        'Zahlungsart: {{ payment_method }}\n<<BOLD>>GESAMT {{ total|currency }}<</BOLD>>\n<<CUT>>',
    },
  };

  function serviceFor(org: Record<string, unknown> | null) {
    const findOne = jest.fn(() => Promise.resolve(org));
    const printTemplateRepository = {
      find: jest.fn(() => Promise.resolve([designed])),
      manager: { findOne },
    };
    const service = new PrintJobsService(
      {} as never,
      {} as never,
      printTemplateRepository as never,
      {} as never,
      {} as never,
    );
    return { service, findOne };
  }

  it.each([
    ['DE without stored currency', { id: ORG, country: 'DE', settings: {} }],
    ['DE with EUR', { id: ORG, country: 'DE', settings: { currency: 'EUR' } }],
    ['no organization found', null],
  ])('%s: own receipt exactly as on dev', async (_case, org) => {
    const { service, findOne } = serviceFor(org);
    const map = await service.agentTemplates(ORG);
    expect(map.receipt).toBe(
      withTseBlock(withPaymentLabel(designed.template.generatedTemplate)),
    );
    expect(findOne).toHaveBeenCalledWith(Organization, {
      where: { id: ORG },
      select: ['id', 'country', 'settings'],
    });
  });

  it('CHF organization: the own receipt gets the Swiss patches', async () => {
    const { service } = serviceFor({
      id: ORG,
      country: 'CH',
      settings: { currency: 'CHF' },
    });
    const map = await service.agentTemplates(ORG);
    expect(map.receipt).toContain(
      'GESAMT {{ total|currency(currency.ascii) }}',
    );
    expect(map.receipt).toContain('Rundung:');
  });
});
