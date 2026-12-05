import type { Event } from '../../database/entities/event.entity';
import { effectiveTableMode } from '../devices/device-order-table';

/**
 * Bietet der Online-Shop „An den Tisch“ an? Nur wenn die Veranstaltung
 * Tische hat — „Keine Tische (Thekenbetrieb)“ gilt auch online.
 */
export function shopOffersTableService(
  event: Pick<Event, 'settings'>,
): boolean {
  return effectiveTableMode(event.settings?.tables) !== 'none';
}
