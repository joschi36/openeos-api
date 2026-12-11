import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import { BookingConfirmationService } from './booking-confirmation.service';
import { LegalService } from './legal.service';
import { EmailService } from '../email/email.service';
import { Event, Organization } from '../../database/entities';
import { TseUnit } from '../../database/entities/tse-unit.entity';

describe('BookingConfirmationService', () => {
  it('confirms in EUR even when the organization sells in CHF', async () => {
    const sendEventBookingConfirmationEmail = jest
      .fn()
      .mockResolvedValue(undefined);
    const service = new BookingConfirmationService(
      {
        findOne: jest.fn().mockResolvedValue(null),
      } as unknown as Repository<TseUnit>,
      { query: jest.fn().mockResolvedValue([]) } as unknown as DataSource,
      { sendEventBookingConfirmationEmail } as unknown as EmailService,
      {
        config: { enabled: true },
        emailDocuments: jest.fn().mockReturnValue([]),
      } as unknown as LegalService,
      { get: jest.fn() } as unknown as ConfigService,
    );

    await service.send({
      event: {
        id: 'event-1',
        name: 'Sommerfest',
        startDate: new Date('2026-09-11T15:00:00.000Z'),
        endDate: new Date('2026-09-12T01:00:00.000Z'),
        billedDays: 1,
        tseIncluded: false,
      } as unknown as Event,
      organization: {
        id: 'org-1',
        name: 'Verein',
        billingEmail: 'kasse@example.org',
        settings: { timezone: 'Europe/Zurich', currency: 'CHF' },
      } as unknown as Organization,
      paymentMethod: 'stripe',
      amount: 25,
    });

    expect(sendEventBookingConfirmationEmail).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'EUR' }),
    );
  });
});
