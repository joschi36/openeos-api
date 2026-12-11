import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DeviceApiController } from './device-api.controller';
import { DeviceType } from '../../database/entities/device.entity';
import { DEVICE_CAPABILITY_KEY } from '../../common/decorators/device-capability.decorator';
import { DeviceCapabilityName } from '../../common/constants/device-capabilities';

jest.mock('uuid', () => ({
  v4: () => jest.requireActual<typeof import('crypto')>('crypto').randomUUID(),
}));

/*
 * `POST /device-api/orders/quote` (Design §3): die Kasse rechnet den
 * Zahlbetrag nicht selbst, sie fragt ihn ab und kassiert genau ihn. Die
 * Rechnung selbst (dieselbe wie bei der Sammelzahlung) pruefen die Tests
 * von PaymentsBatchService.quoteBatch.
 */
function controller(paymentsBatchService: unknown) {
  const none = undefined as never;
  const args = new Array<never>(26).fill(none);
  args[22] = paymentsBatchService as never;
  return new DeviceApiController(
    ...(args as unknown as ConstructorParameters<typeof DeviceApiController>),
  );
}

const till = {
  id: 'dev-1',
  organizationId: 'org-1',
  type: DeviceType.POS,
} as never;

const QUOTE = {
  orders: [{ id: 'o1', total: 4.3, roundingAmount: -0.02 }],
  due: 4.3,
  tip: 0,
  tokenAmount: 0,
  currency: 'CHF',
};

describe('DeviceApiController.quoteOrders', () => {
  it('is POST device-api/orders/quote for tills (sales capability)', () => {
    const handler = Object.getOwnPropertyDescriptor(
      DeviceApiController.prototype,
      'quoteOrders',
    )?.value as object;
    expect(Reflect.getMetadata(PATH_METADATA, DeviceApiController)).toBe(
      'device-api',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('orders/quote');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.POST,
    );
    expect(Reflect.getMetadata(DEVICE_CAPABILITY_KEY, handler)).toBe(
      DeviceCapabilityName.SALES,
    );
  });

  it('returns the quote of the batch computation for the device organization', async () => {
    const service = { quoteBatch: jest.fn(() => Promise.resolve(QUOTE)) };
    const dto = { orderIds: ['o1'], tipAmount: 0, discountAmount: 0 };

    await expect(controller(service).quoteOrders(till, dto)).resolves.toEqual({
      data: QUOTE,
    });
    expect(service.quoteBatch).toHaveBeenCalledWith('org-1', dto);
  });

  it('a discount needs the discount permission of the waiter, like the batch', async () => {
    const service = { quoteBatch: jest.fn(() => Promise.resolve(QUOTE)) };
    const waiter = {
      waiterId: 'w1',
      userId: null,
      permissions: { discount: false },
    } as never;

    await expect(
      controller(service).quoteOrders(
        till,
        { orderIds: ['o1'], discountAmount: 1 },
        waiter,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.quoteBatch).not.toHaveBeenCalled();
  });
});
