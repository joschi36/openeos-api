import { ORDER_EXAMPLE, ORDERS_EXPORT_RESPONSE } from './orders.openapi';
import { ORDER_COLUMNS } from './orders-export.service';

/* Swagger-Beispiele folgen dem, was die API wirklich liefert. */
describe('orders OpenAPI examples', () => {
  it('an order carries its rounding line and metadata (entity columns)', () => {
    expect(ORDER_EXAMPLE).toMatchObject({ roundingAmount: 0, metadata: {} });
  });

  it('the CSV example has the current header', () => {
    const example = ORDERS_EXPORT_RESPONSE.content['text/csv'].example;
    expect(example.split('\r\n')[0]).toBe(
      ORDER_COLUMNS.map((c) => c.header).join(';'),
    );
  });
});
