import type { ProductOptionGroup } from '../../../database/entities/product.entity';

/**
 * Inhalt der Demo-Veranstaltung „Sommerfest Musterverein“ (DemoEventService).
 *
 * Reine Daten, ohne Datenbank: Kategorien, Produkte, Station, Tische,
 * Bedienungen, Helferplan und die Vorlagen fuer die Beispielbestellungen.
 * Deutsch und Englisch — die Sprache folgt der Organisation bzw. dem
 * Benutzer (`demoLocaleFor`). Preise in Euro, Steuersaetze in Prozent; der
 * Generator setzt 0 %, wenn die Organisation keine Umsatzsteuer ausweist.
 */

export type DemoLocale = 'de' | 'en';

export interface DemoCategory {
  key: string;
  name: string;
  color: string;
  /** Kategorie-Icon aus dem Linien-Set (`oe:<name>`). */
  icon: string;
  /** Speisen laufen ueber die Kueche (Stationsanzeige). */
  kitchen: boolean;
}

export interface DemoProduct {
  key: string;
  category: string;
  name: string;
  price: number;
  /** Regelsatz (DE): Getraenke 19 %, Speisen zum Mitnehmen 7 %. */
  taxRate: number;
  /** Produkt-Icon (`pos-icon:<id>`); null = Icon der Kategorie. */
  icon: string | null;
  /** Mit Becherpfand. */
  pfand: boolean;
  favorite?: boolean;
  options?: ProductOptionGroup[];
}

export interface DemoShiftJob {
  name: string;
  color: string;
  requiredWorkers: number;
  /** Schichten: Tag (0 = erster Veranstaltungstag) und Uhrzeiten. */
  shifts: { day: number; start: string; end: string }[];
}

export interface DemoContent {
  eventName: string;
  eventDescription: string;
  stationName: string;
  categories: DemoCategory[];
  products: DemoProduct[];
  pfandName: string;
  pfandAmount: number;
  /** Name der Wertmarke in Euro (unveraendert wie bisher). */
  tokenName: string;
  /** Name der Wertmarke mit dem formatierten Wert in einer anderen Waehrung. */
  tokenNameWithValue: (value: string) => string;
  tokenValue: number;
  areaName: string;
  /** Kennbuchstabe der Tische (D1 … D10). */
  tableLabelPrefixes: string[];
  tableCount: number;
  waiters: { name: string; shortName: string; role: 'service' | 'lead' }[];
  shiftPlanName: string;
  shiftPlanDescription: string;
  shiftJobs: DemoShiftJob[];
  customerNames: string[];
}

const COLORS = {
  drinks: '#2563eb',
  beer: '#d97706',
  food: '#dc2626',
  sweets: '#db2777',
  coffee: '#78350f',
  kitchen: '#ea580c',
} as const;

function sauces(locale: DemoLocale): ProductOptionGroup {
  return locale === 'de'
    ? {
        name: 'Soße',
        type: 'multiple',
        required: false,
        options: [
          { name: 'Ketchup', priceModifier: 0, default: true },
          { name: 'Mayo', priceModifier: 0 },
          { name: 'Currysoße', priceModifier: 0.3 },
        ],
      }
    : {
        name: 'Sauce',
        type: 'multiple',
        required: false,
        options: [
          { name: 'Ketchup', priceModifier: 0, default: true },
          { name: 'Mayo', priceModifier: 0 },
          { name: 'Curry sauce', priceModifier: 0.3 },
        ],
      };
}

function size(locale: DemoLocale, upcharge: number): ProductOptionGroup {
  return {
    name: locale === 'de' ? 'Größe' : 'Size',
    type: 'single',
    required: true,
    options: [
      {
        name: locale === 'de' ? '0,3 l' : '0.3 l',
        priceModifier: 0,
        default: true,
      },
      { name: locale === 'de' ? '0,5 l' : '0.5 l', priceModifier: upcharge },
    ],
  };
}

const DE: DemoContent = {
  eventName: 'Sommerfest Musterverein',
  eventDescription:
    'Demo-Veranstaltung mit Beispieldaten zum Ausprobieren. Alles läuft im Testmodus: kein echtes Geld, keine TSE, nichts zählt in Umsatz oder Abrechnung.',
  stationName: 'Küche',
  categories: [
    {
      key: 'drinks',
      name: 'Getränke',
      color: COLORS.drinks,
      icon: 'oe:soda',
      kitchen: false,
    },
    {
      key: 'beer',
      name: 'Bier & Wein',
      color: COLORS.beer,
      icon: 'oe:beer',
      kitchen: false,
    },
    {
      key: 'food',
      name: 'Speisen',
      color: COLORS.food,
      icon: 'oe:fries',
      kitchen: true,
    },
    {
      key: 'sweets',
      name: 'Süßes',
      color: COLORS.sweets,
      icon: 'oe:cake',
      kitchen: false,
    },
    {
      key: 'coffee',
      name: 'Kaffee & Kuchen',
      color: COLORS.coffee,
      icon: 'oe:coffee',
      kitchen: false,
    },
  ],
  products: [
    {
      key: 'cola',
      category: 'drinks',
      name: 'Cola',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:cola',
      pfand: true,
      favorite: true,
      options: [size('de', 1)],
    },
    {
      key: 'spezi',
      category: 'drinks',
      name: 'Spezi',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:spezi',
      pfand: true,
    },
    {
      key: 'apfelschorle',
      category: 'drinks',
      name: 'Apfelschorle',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:apfelschorle',
      pfand: true,
    },
    {
      key: 'wasser',
      category: 'drinks',
      name: 'Wasser',
      price: 2.5,
      taxRate: 19,
      icon: 'pos-icon:wasser',
      pfand: true,
    },
    {
      key: 'pils',
      category: 'beer',
      name: 'Pils',
      price: 3.5,
      taxRate: 19,
      icon: 'pos-icon:pils',
      pfand: true,
      favorite: true,
      options: [size('de', 1.5)],
    },
    {
      key: 'radler',
      category: 'beer',
      name: 'Radler',
      price: 3.5,
      taxRate: 19,
      icon: 'pos-icon:radler',
      pfand: true,
    },
    {
      key: 'weinschorle',
      category: 'beer',
      name: 'Weinschorle',
      price: 4,
      taxRate: 19,
      icon: 'pos-icon:weinschorle',
      pfand: true,
    },
    {
      key: 'rotwein',
      category: 'beer',
      name: 'Rotwein 0,2 l',
      price: 4.5,
      taxRate: 19,
      icon: 'pos-icon:rotwein',
      pfand: true,
    },
    {
      key: 'pommes',
      category: 'food',
      name: 'Pommes',
      price: 3.5,
      taxRate: 7,
      icon: 'pos-icon:pommes',
      pfand: false,
      favorite: true,
      options: [sauces('de')],
    },
    {
      key: 'bratwurst',
      category: 'food',
      name: 'Bratwurst im Brötchen',
      price: 4,
      taxRate: 7,
      icon: 'pos-icon:grillwurst-brot',
      pfand: false,
      favorite: true,
      options: [
        {
          name: 'Senf & Ketchup',
          type: 'multiple',
          required: false,
          options: [
            { name: 'Senf', priceModifier: 0, default: true },
            { name: 'Ketchup', priceModifier: 0 },
          ],
        },
      ],
    },
    {
      key: 'currywurst',
      category: 'food',
      name: 'Currywurst mit Pommes',
      price: 7.5,
      taxRate: 7,
      icon: 'pos-icon:currywurst-pommes',
      pfand: false,
      options: [
        {
          name: 'Schärfe',
          type: 'single',
          required: true,
          options: [
            { name: 'mild', priceModifier: 0, default: true },
            { name: 'scharf', priceModifier: 0.5 },
          ],
        },
      ],
    },
    {
      key: 'burger',
      category: 'food',
      name: 'Burger',
      price: 8.5,
      taxRate: 7,
      icon: 'pos-icon:hamburger',
      pfand: false,
      options: [
        {
          name: 'Extras',
          type: 'multiple',
          required: false,
          options: [
            { name: 'Käse', priceModifier: 1 },
            { name: 'Bacon', priceModifier: 1.5 },
          ],
        },
        {
          name: 'Zutaten',
          type: 'ingredients',
          required: false,
          options: [
            { name: 'Zwiebeln', priceModifier: 0, default: true },
            { name: 'Gurke', priceModifier: 0, default: true },
            { name: 'Tomate', priceModifier: 0, default: true },
          ],
        },
      ],
    },
    {
      key: 'steak',
      category: 'food',
      name: 'Steak im Brot',
      price: 7,
      taxRate: 7,
      icon: 'pos-icon:steak-brot',
      pfand: false,
    },
    {
      key: 'crepe-nutella',
      category: 'sweets',
      name: 'Crêpe Nuss-Nougat',
      price: 4,
      taxRate: 7,
      icon: 'pos-icon:crepes-nutella',
      pfand: false,
    },
    {
      key: 'crepe-zucker',
      category: 'sweets',
      name: 'Crêpe Zucker & Zimt',
      price: 3.5,
      taxRate: 7,
      icon: 'pos-icon:crepes-puderzucker',
      pfand: false,
    },
    {
      key: 'kaffee',
      category: 'coffee',
      name: 'Kaffee',
      price: 2,
      taxRate: 19,
      icon: null,
      pfand: false,
    },
    {
      key: 'kuchen',
      category: 'coffee',
      name: 'Stück Kuchen',
      price: 2.5,
      taxRate: 7,
      icon: null,
      pfand: false,
    },
  ],
  pfandName: 'Becherpfand (Demo)',
  pfandAmount: 2,
  tokenName: 'Wertmarke 1 € (Demo)',
  tokenNameWithValue: (value) => `Wertmarke ${value} (Demo)`,
  tokenValue: 1,
  areaName: 'Festzelt (Demo)',
  tableLabelPrefixes: ['D', 'Demo ', 'DT'],
  tableCount: 10,
  waiters: [
    { name: 'Anna (Demo)', shortName: 'Anna', role: 'lead' },
    { name: 'Ben (Demo)', shortName: 'Ben', role: 'service' },
  ],
  shiftPlanName: 'Helferplan Sommerfest',
  shiftPlanDescription:
    'Beispiel-Helferplan der Demo-Veranstaltung. Veröffentliche ihn, um die Anmeldeseite für Helfer auszuprobieren.',
  shiftJobs: [
    {
      name: 'Aufbau',
      color: '#4d7c0f',
      requiredWorkers: 4,
      shifts: [{ day: 0, start: '10:00', end: '13:00' }],
    },
    {
      name: 'Theke',
      color: COLORS.beer,
      requiredWorkers: 2,
      shifts: [
        { day: 0, start: '16:00', end: '19:00' },
        { day: 0, start: '19:00', end: '22:00' },
        { day: 1, start: '16:00', end: '19:00' },
      ],
    },
    {
      name: 'Grill',
      color: COLORS.kitchen,
      requiredWorkers: 2,
      shifts: [
        { day: 0, start: '17:00', end: '20:00' },
        { day: 1, start: '17:00', end: '20:00' },
      ],
    },
    {
      name: 'Kasse',
      color: COLORS.drinks,
      requiredWorkers: 1,
      shifts: [
        { day: 0, start: '16:00', end: '20:00' },
        { day: 1, start: '16:00', end: '20:00' },
      ],
    },
    {
      name: 'Abbau',
      color: '#475569',
      requiredWorkers: 4,
      shifts: [{ day: 2, start: '10:00', end: '13:00' }],
    },
  ],
  customerNames: ['Lena', 'Jonas', 'Mia', 'Paul', 'Emma', 'Felix'],
};

const EN: DemoContent = {
  eventName: 'Summer Fair Sample Club',
  eventDescription:
    'Demo event with sample data to try things out. Everything runs in test mode: no real money, no TSE, nothing counts towards revenue or billing.',
  stationName: 'Kitchen',
  categories: [
    {
      key: 'drinks',
      name: 'Drinks',
      color: COLORS.drinks,
      icon: 'oe:soda',
      kitchen: false,
    },
    {
      key: 'beer',
      name: 'Beer & Wine',
      color: COLORS.beer,
      icon: 'oe:beer',
      kitchen: false,
    },
    {
      key: 'food',
      name: 'Food',
      color: COLORS.food,
      icon: 'oe:fries',
      kitchen: true,
    },
    {
      key: 'sweets',
      name: 'Sweets',
      color: COLORS.sweets,
      icon: 'oe:cake',
      kitchen: false,
    },
    {
      key: 'coffee',
      name: 'Coffee & Cake',
      color: COLORS.coffee,
      icon: 'oe:coffee',
      kitchen: false,
    },
  ],
  products: [
    {
      key: 'cola',
      category: 'drinks',
      name: 'Cola',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:cola',
      pfand: true,
      favorite: true,
      options: [size('en', 1)],
    },
    {
      key: 'spezi',
      category: 'drinks',
      name: 'Cola & Orange',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:spezi',
      pfand: true,
    },
    {
      key: 'apfelschorle',
      category: 'drinks',
      name: 'Apple Spritzer',
      price: 3,
      taxRate: 19,
      icon: 'pos-icon:apfelschorle',
      pfand: true,
    },
    {
      key: 'wasser',
      category: 'drinks',
      name: 'Water',
      price: 2.5,
      taxRate: 19,
      icon: 'pos-icon:wasser',
      pfand: true,
    },
    {
      key: 'pils',
      category: 'beer',
      name: 'Lager',
      price: 3.5,
      taxRate: 19,
      icon: 'pos-icon:pils',
      pfand: true,
      favorite: true,
      options: [size('en', 1.5)],
    },
    {
      key: 'radler',
      category: 'beer',
      name: 'Shandy',
      price: 3.5,
      taxRate: 19,
      icon: 'pos-icon:radler',
      pfand: true,
    },
    {
      key: 'weinschorle',
      category: 'beer',
      name: 'Wine Spritzer',
      price: 4,
      taxRate: 19,
      icon: 'pos-icon:weinschorle',
      pfand: true,
    },
    {
      key: 'rotwein',
      category: 'beer',
      name: 'Red Wine 0.2 l',
      price: 4.5,
      taxRate: 19,
      icon: 'pos-icon:rotwein',
      pfand: true,
    },
    {
      key: 'pommes',
      category: 'food',
      name: 'Fries',
      price: 3.5,
      taxRate: 7,
      icon: 'pos-icon:pommes',
      pfand: false,
      favorite: true,
      options: [sauces('en')],
    },
    {
      key: 'bratwurst',
      category: 'food',
      name: 'Bratwurst in a Bun',
      price: 4,
      taxRate: 7,
      icon: 'pos-icon:grillwurst-brot',
      pfand: false,
      favorite: true,
      options: [
        {
          name: 'Mustard & Ketchup',
          type: 'multiple',
          required: false,
          options: [
            { name: 'Mustard', priceModifier: 0, default: true },
            { name: 'Ketchup', priceModifier: 0 },
          ],
        },
      ],
    },
    {
      key: 'currywurst',
      category: 'food',
      name: 'Currywurst with Fries',
      price: 7.5,
      taxRate: 7,
      icon: 'pos-icon:currywurst-pommes',
      pfand: false,
      options: [
        {
          name: 'Spice level',
          type: 'single',
          required: true,
          options: [
            { name: 'mild', priceModifier: 0, default: true },
            { name: 'hot', priceModifier: 0.5 },
          ],
        },
      ],
    },
    {
      key: 'burger',
      category: 'food',
      name: 'Burger',
      price: 8.5,
      taxRate: 7,
      icon: 'pos-icon:hamburger',
      pfand: false,
      options: [
        {
          name: 'Extras',
          type: 'multiple',
          required: false,
          options: [
            { name: 'Cheese', priceModifier: 1 },
            { name: 'Bacon', priceModifier: 1.5 },
          ],
        },
        {
          name: 'Ingredients',
          type: 'ingredients',
          required: false,
          options: [
            { name: 'Onions', priceModifier: 0, default: true },
            { name: 'Pickles', priceModifier: 0, default: true },
            { name: 'Tomato', priceModifier: 0, default: true },
          ],
        },
      ],
    },
    {
      key: 'steak',
      category: 'food',
      name: 'Steak Sandwich',
      price: 7,
      taxRate: 7,
      icon: 'pos-icon:steak-brot',
      pfand: false,
    },
    {
      key: 'crepe-nutella',
      category: 'sweets',
      name: 'Chocolate Hazelnut Crêpe',
      price: 4,
      taxRate: 7,
      icon: 'pos-icon:crepes-nutella',
      pfand: false,
    },
    {
      key: 'crepe-zucker',
      category: 'sweets',
      name: 'Cinnamon Sugar Crêpe',
      price: 3.5,
      taxRate: 7,
      icon: 'pos-icon:crepes-puderzucker',
      pfand: false,
    },
    {
      key: 'kaffee',
      category: 'coffee',
      name: 'Coffee',
      price: 2,
      taxRate: 19,
      icon: null,
      pfand: false,
    },
    {
      key: 'kuchen',
      category: 'coffee',
      name: 'Slice of Cake',
      price: 2.5,
      taxRate: 7,
      icon: null,
      pfand: false,
    },
  ],
  pfandName: 'Cup deposit (demo)',
  pfandAmount: 2,
  tokenName: 'Token €1 (demo)',
  tokenNameWithValue: (value) => `Token ${value} (demo)`,
  tokenValue: 1,
  areaName: 'Festival tent (demo)',
  tableLabelPrefixes: ['D', 'Demo ', 'DT'],
  tableCount: 10,
  waiters: [
    { name: 'Anna (demo)', shortName: 'Anna', role: 'lead' },
    { name: 'Ben (demo)', shortName: 'Ben', role: 'service' },
  ],
  shiftPlanName: 'Summer fair helper plan',
  shiftPlanDescription:
    'Sample helper plan of the demo event. Publish it to try the sign-up page for helpers.',
  shiftJobs: [
    {
      name: 'Set-up',
      color: '#4d7c0f',
      requiredWorkers: 4,
      shifts: [{ day: 0, start: '10:00', end: '13:00' }],
    },
    {
      name: 'Bar',
      color: COLORS.beer,
      requiredWorkers: 2,
      shifts: [
        { day: 0, start: '16:00', end: '19:00' },
        { day: 0, start: '19:00', end: '22:00' },
        { day: 1, start: '16:00', end: '19:00' },
      ],
    },
    {
      name: 'Grill',
      color: COLORS.kitchen,
      requiredWorkers: 2,
      shifts: [
        { day: 0, start: '17:00', end: '20:00' },
        { day: 1, start: '17:00', end: '20:00' },
      ],
    },
    {
      name: 'Till',
      color: COLORS.drinks,
      requiredWorkers: 1,
      shifts: [
        { day: 0, start: '16:00', end: '20:00' },
        { day: 1, start: '16:00', end: '20:00' },
      ],
    },
    {
      name: 'Clean-up',
      color: '#475569',
      requiredWorkers: 4,
      shifts: [{ day: 2, start: '10:00', end: '13:00' }],
    },
  ],
  customerNames: ['Lena', 'Jonas', 'Mia', 'Paul', 'Emma', 'Felix'],
};

export function demoContent(locale: DemoLocale): DemoContent {
  return locale === 'en' ? EN : DE;
}

/**
 * Sprache der Beispieldaten: die der Organisation, sonst die des
 * Benutzers, sonst Deutsch. Alles ausser Englisch faellt auf Deutsch.
 */
export function demoLocaleFor(
  organizationLocale: unknown,
  userLocale: unknown,
): DemoLocale {
  const pick = (value: unknown): DemoLocale | null => {
    if (typeof value !== 'string' || !value.trim()) return null;
    return value.trim().toLowerCase().startsWith('en') ? 'en' : 'de';
  };
  return pick(organizationLocale) ?? pick(userLocale) ?? 'de';
}
