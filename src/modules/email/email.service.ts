import { Injectable, Logger } from '@nestjs/common';
import {
  absatz,
  codeBlock,
  datenblock,
  ersatzlink,
  escapeHtml,
  escapeHtmlMitUmbruechen,
  hinweis,
  knopf,
  rahmen,
  stapeln,
  ueberschrift,
  zitat,
  fussnote,
} from './email-template';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { EventRefundVia } from '../../database/entities/event-billing-cancellation.entity';
import { VAT_EXEMPT_NOTE } from '../../common/constants/billing-text';
import {
  PLATFORM_CURRENCY,
  currencyOf,
  formatMoney,
} from '../../common/currency';
import type { Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Anzeigename statt „OpenEOS“ (Absenderadresse bleibt dieselbe). */
  fromName?: string;
  replyTo?: string;
  attachments?: {
    filename: string;
    content: Buffer;
    contentType: string;
    /** Inline-Bild (`<img src="cid:…">`). */
    cid?: string;
  }[];
  /**
   * Empfaenger nicht ins Log schreiben (Beleg-Mails an Gaeste: die Adresse
   * wird nur fuer den Versand verwendet und nirgends gespeichert).
   */
  redactRecipient?: boolean;
}

/**
 * Wie das Geld nach Storno/Kulanz zurueckgeht — je nach Zahlweg der
 * Freischaltung (Stripe-Checkout, Stripe-Rechnung, Altfall auf Rechnung).
 */
function rueckwegText(
  options: {
    via: 'stripe' | 'invoice';
    invoiceVoided?: boolean;
    refundVia?: EventRefundVia | null;
  },
  kulanz: boolean,
): string {
  if (options.via === 'stripe') {
    return kulanz
      ? 'Der Betrag geht auf die Karte bzw. das Konto zurück, mit dem du bezahlt hast – bei Karten meist in 5–10 Werktagen, bei Lastschrift in etwa 5 Werktagen. Die Gutschrift findest du unter Rechnungen.'
      : 'Der volle Betrag geht auf die Karte bzw. das Konto zurück, mit dem du bezahlt hast – bei Karten meist in 5–10 Werktagen, bei Lastschrift in etwa 5 Werktagen. Die Stornorechnung findest du unter Rechnungen.';
  }
  switch (options.refundVia) {
    case 'void':
      return 'Die Rechnung von Stripe ist storniert – du musst nichts mehr bezahlen. Unter Rechnungen steht sie als storniert.';
    case 'credit_note_open':
      return 'Die Rechnung war noch offen. Stripe hat eine Gutschrift darauf ausgestellt, der offene Betrag ist entsprechend gesunken – bezahle bitte nur noch den Rest.';
    case 'credit_note_refund':
      return 'Du hattest die Rechnung schon bezahlt. Stripe hat dazu eine Stornorechnung ausgestellt und erstattet den Betrag auf dem Weg, auf dem du bezahlt hast – bei Karte und Lastschrift automatisch innerhalb weniger Werktage.';
    case 'credit_note_out_of_band':
      return 'Du hattest die Rechnung schon bezahlt. Stripe hat dazu eine Stornorechnung ausgestellt; den Betrag überweisen wir dir in den nächsten Tagen zurück.';
    default:
      return kulanz
        ? 'Du hattest auf Rechnung bestellt. Wir verrechnen den Betrag mit deiner Rechnung bzw. schicken dir eine Gutschrift; einen bereits überwiesenen Anteil erstatten wir zurück.'
        : 'Du hattest auf Rechnung bestellt. Ist die Rechnung schon gestellt, bekommst du von uns eine Stornorechnung; einen bereits überwiesenen Betrag erstatten wir zurück.';
  }
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter<SMTPTransport.SentMessageInfo> | null = null;
  private readonly isEnabled: boolean;
  private readonly fromAddress: string;
  private readonly fromEmail: string;
  readonly appUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.isEnabled = this.configService.get<boolean>('email.enabled') === true;
    const fromEmail =
      this.configService.get<string>('email.from') || 'noreply@openeos.de';
    const fromName =
      this.configService.get<string>('email.fromName') || 'OpenEOS';
    this.fromEmail = fromEmail;
    this.fromAddress = `${fromName} <${fromEmail}>`;
    // Public app URL — used for verify links, registration confirmations, etc.
    // Fallback points at the hosted production frontend so a missing env var
    // doesn't leave helpers staring at `http://localhost:3000` links.
    this.appUrl =
      this.configService.get<string>('APP_URL') || 'https://app.openeos.de';

    if (this.isEnabled) {
      this.initializeTransporter();
    } else {
      this.logger.warn(
        'Email service is disabled. Set EMAIL_ENABLED=true to enable.',
      );
    }
  }

  private initializeTransporter(): void {
    const host = this.configService.get<string>('email.host');
    const port = this.configService.get<number>('email.port') || 587;
    const user = this.configService.get<string>('email.user');
    const pass = this.configService.get<string>('email.password');

    if (!host || !user || !pass) {
      this.logger.error(
        'Email configuration incomplete. Check EMAIL_HOST, EMAIL_USER, EMAIL_PASSWORD.',
      );
      return;
    }

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass,
      },
    });

    // Verify connection on startup
    this.transporter.verify((error) => {
      if (error) {
        this.logger.error(
          `Email transporter verification failed: ${error.message}`,
        );
      } else {
        this.logger.log('Email transporter is ready');
      }
    });
  }

  /** Ist der Mailversand eingerichtet (`EMAIL_ENABLED`)? */
  get enabled(): boolean {
    return this.isEnabled;
  }

  async sendEmail(options: SendEmailOptions): Promise<boolean> {
    const recipient = options.redactRecipient ? '(Gast)' : options.to;
    if (!this.isEnabled) {
      this.logger.debug(
        `[DEV] Would send email to ${recipient}: ${options.subject}`,
      );
      this.logger.debug(
        `[DEV] Content: ${options.text || options.html.substring(0, 200)}...`,
      );
      return true;
    }

    if (!this.transporter) {
      this.logger.error('Email transporter not initialized');
      return false;
    }

    try {
      const info = await this.transporter.sendMail({
        from: options.fromName
          ? { name: options.fromName, address: this.fromEmail }
          : this.fromAddress,
        to: options.to,
        ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        subject: options.subject,
        html: options.html,
        text: options.text || this.stripHtml(options.html),
        ...(options.attachments ? { attachments: options.attachments } : {}),
      });

      this.logger.log(`Email sent to ${recipient}: ${info.messageId}`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send email to ${recipient}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  private stripHtml(html: string): string {
    return html
      .replace(/<[^>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ============ Rechtstexte: Registrierung und Buchung ============

  /**
   * Nach der Registrierung: welche Fassungen von AGB und AVV angenommen
   * wurden, mit Links auf genau diese Fassungen und ihre PDFs (AGB Ziffer
   * 3.4, AVV Ziffer 1.2). Bestaetigt nur den Eingang — die Annahme durch
   * LUXCODE ist das nicht (AGB Ziffer 3.3).
   */
  async sendRegistrationLegalEmail(options: {
    to: string;
    firstName: string;
    organizationName: string | null;
    acceptedAt: Date;
    documents: LegalEmailDocument[];
    privacy: { url: string; pdfUrl: string };
  }): Promise<boolean> {
    const subject =
      'Deine Registrierung bei OpenEOS: AGB und Auftragsverarbeitungsvertrag';
    const zeitpunkt = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'Europe/Berlin',
    }).format(options.acceptedAt);
    const zeilen: [string, string][] = [];
    if (options.organizationName) {
      zeilen.push(['Organisation', options.organizationName]);
    }
    zeilen.push(['Angenommen am', `${zeitpunkt} Uhr`]);
    for (const doc of options.documents) {
      zeilen.push([doc.label, `Fassung vom ${fassungsdatum(doc.version)}`]);
    }

    const html = rahmen({
      kontext: 'Registrierung',
      titel: `OpenEOS — ${subject}`,
      preheader:
        'Die Fassungen von AGB und Auftragsverarbeitungsvertrag, die du bei der Registrierung angenommen hast – zum Nachlesen und Speichern.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(`Danke, ${options.firstName}.`) +
          absatz(
            'Wir haben deine Registrierung erhalten. Dabei hast du die Allgemeinen Geschäftsbedingungen (AGB) und den Auftragsverarbeitungsvertrag (AVV) angenommen und bestätigt, dass du für ein Unternehmen, eine juristische Person des öffentlichen Rechts, einen Verein (eingetragen oder nicht), eine Stiftung oder eine sonstige Organisation handelst – nicht als Verbraucher – und die Organisation vertreten darfst.',
          ),
        datenblock('Deine Annahme', zeilen),
        absatz('Hier sind genau diese Fassungen zum Nachlesen und Speichern:') +
          dokumentLinks(options.documents),
        absatz(
          `Wie wir deine Daten verarbeiten, steht in der <a href="${escapeHtml(options.privacy.url)}">Datenschutzerklärung</a> (<a href="${escapeHtml(options.privacy.pdfUrl)}">PDF</a>). Alle Texte findest du jederzeit in der App unter „Rechtliches“.`,
          true,
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Buchungsbestaetigung einer Freischaltung (AGB Ziffer 3.3 und 3.4):
   * Leistung, Tage, Preis, Zahlungsweg, die geltenden Fassungen von AGB und
   * AVV und — bei Cloud-TSE — die Angaben fuer die Mitteilung an das
   * Finanzamt (§ 146a Abs. 4 AO).
   */
  async sendEventBookingConfirmationEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    startDate: Date | null;
    endDate: Date | null;
    timeZone: string;
    days: number | null;
    tseIncluded: boolean;
    amount: number;
    currency: string;
    paymentMethod: 'stripe' | 'invoice';
    invoiceNumber: string | null;
    bookedAt: Date;
    documents: LegalEmailDocument[];
    elster: BookingElsterData | null;
    /** Notfall-Support (AGB 18.2), `null`: keine Nummer hinterlegt. */
    emergencyPhone?: { phone: string; telUri: string } | null;
  }): Promise<boolean> {
    const subject = `Buchungsbestätigung: ${options.eventName}`;
    const betrag = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: options.currency || 'EUR',
    }).format(options.amount);
    const datum = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'medium',
      timeZone: options.timeZone,
    });
    const zeitraum =
      options.startDate && options.endDate
        ? `${datum.format(options.startDate)} – ${datum.format(options.endDate)}`
        : options.startDate
          ? datum.format(options.startDate)
          : '–';
    const tage = options.days ?? 0;
    const leistung =
      `Freischaltung von OpenEOS (Tagesnutzung) für ${tage} Event-${tage === 1 ? 'Tag' : 'Tage'}` +
      (options.tseIncluded ? ', Cloud-TSE inklusive' : '');
    const zeilen: [string, string][] = [
      ['Organisation', options.organizationName],
      ['Veranstaltung', options.eventName],
      ['Zeitraum', zeitraum],
      ['Leistung', leistung],
      ['Preis', betrag],
      [
        'Zahlung',
        options.paymentMethod === 'invoice'
          ? `Auf Rechnung${options.invoiceNumber ? ` (${options.invoiceNumber})` : ''}`
          : 'Karte oder Lastschrift über Stripe',
      ],
      [
        'Gebucht am',
        new Intl.DateTimeFormat('de-DE', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: options.timeZone,
        }).format(options.bookedAt) + ' Uhr',
      ],
    ];

    const elster = options.elster;
    let elsterBlock: string | null = null;
    if (elster) {
      const e: [string, string][] = [
        ['Software', `${elster.softwareName} (${elster.manufacturer})`],
        ['Version', elster.softwareVersion],
        ['Seriennummer Kasse', elster.registerSerial],
      ];
      if (elster.tse) {
        e.push(['TSE-Seriennummer', elster.tse.serialNumber ?? '–']);
        e.push(['Zertifizierungs-ID', elster.tse.certificationId ?? '–']);
        if (elster.tse.certificateExpiresAt) {
          e.push([
            'Zertifikat gültig bis',
            datum.format(elster.tse.certificateExpiresAt),
          ]);
        }
        if (elster.tse.activatedAt) {
          e.push(['TSE in Betrieb seit', datum.format(elster.tse.activatedAt)]);
        }
      }
      elsterBlock = stapeln(
        datenblock('Angaben für die Finanzamt-Meldung (ELSTER)', e),
        absatz(
          elster.tse
            ? 'Diese Angaben brauchst du für die Mitteilung nach § 146a Abs. 4 AO über „Mein ELSTER“. Du findest sie mit dem Verlauf aller TSEs auch in der App unter „Rechtliches“.'
            : 'Die Cloud-TSE wird frühestens im Monat des Veranstaltungsbeginns eingerichtet. Ihre Seriennummer und das Zertifikat findest du dann in der App unter „Rechtliches“ → „Angaben für die Finanzamt-Meldung (ELSTER)“.',
        ),
      );
    }

    const html = rahmen({
      kontext: 'Buchung',
      titel: `OpenEOS — ${subject}`,
      preheader: `Wir bestätigen deine Buchung für „${options.eventName}“: ${leistung}, ${betrag}.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Deine Buchung ist bestätigt.') +
          absatz(
            `Wir bestätigen deine Buchung für „${options.eventName}“. Die Veranstaltung ist freigeschaltet.`,
          ),
        datenblock('Buchung', zeilen),
        absatz(VAT_EXEMPT_NOTE),
        absatz(
          'Für die Buchung gelten diese Fassungen – zum Nachlesen und Speichern:',
        ) + dokumentLinks(options.documents),
        elsterBlock,
        options.emergencyPhone
          ? hinweis(
              'Notfall-Support am Veranstaltungstag',
              `Bei kritischen Störungen während deiner gebuchten Veranstaltung, z. B. wenn die Kasse ausfällt, erreichst du uns telefonisch unter <a href="${escapeHtml(options.emergencyPhone.telUri)}" style="color:inherit;font-weight:bold">${escapeHtml(options.emergencyPhone.phone)}</a>. Für alles andere schreib uns bitte im Support-Chat in der App oder per E-Mail.`,
              true,
            )
          : null,
        knopf(`${this.appUrl}/events`, 'Zur Veranstaltung'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  // ============ Registration / Email Verification Templates ============

  async sendEmailVerificationEmail(options: {
    to: string;
    firstName: string;
    verifyUrl: string;
  }): Promise<boolean> {
    const subject = 'Bitte bestätige deine E-Mail-Adresse';
    const html = rahmen({
      kontext: 'Konto aktivieren',
      titel: 'OpenEOS — E-Mail bestätigen',
      preheader:
        'Ein Klick, und dein OpenEOS-Konto ist einsatzbereit. Der Link gilt 24 Stunden.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(`Willkommen, ${options.firstName}.`) +
          absatz('Bestätige deine Adresse, dann steht dein Konto bereit.'),
        knopf(options.verifyUrl, 'E-Mail-Adresse bestätigen'),
        ersatzlink(options.verifyUrl),
        hinweis(
          'Nicht angefordert?',
          'Dann ignoriere diese Mail — ohne Bestätigung entsteht kein Konto. Der Link gilt 24 Stunden.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Neue Adresse fuer ein bestehendes Konto bestaetigen. Geht an die neue
   * Adresse; erst der Klick stellt um, bis dahin gilt die alte.
   */
  async sendEmailChangeVerificationEmail(options: {
    to: string;
    firstName: string;
    verifyUrl: string;
    hoursValid: number;
  }): Promise<boolean> {
    const subject = 'Bestätige deine neue E-Mail-Adresse';
    const html = rahmen({
      kontext: 'Konto',
      titel: 'OpenEOS — Neue E-Mail-Adresse bestätigen',
      preheader: `Ein Klick, dann meldest du dich mit dieser Adresse an. Der Link gilt ${options.hoursValid} Stunden.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Neue Adresse bestätigen.') +
          absatz(
            `Hallo ${options.firstName}, du möchtest dein OpenEOS-Konto auf diese Adresse umstellen. Bestätige sie mit dem Knopf, danach meldest du dich mit ihr an.`,
          ),
        knopf(options.verifyUrl, 'Neue Adresse bestätigen'),
        ersatzlink(options.verifyUrl),
        hinweis(
          'Nicht angefordert?',
          `Dann ignoriere diese Mail — ohne Klick ändert sich nichts. Der Link gilt ${options.hoursValid} Stunden.`,
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendPasswordResetEmail(options: {
    to: string;
    firstName: string;
    resetUrl: string;
  }): Promise<boolean> {
    const subject = 'Passwort zurücksetzen';
    const html = rahmen({
      kontext: 'Passwort',
      titel: 'OpenEOS — Passwort zurücksetzen',
      preheader:
        'Neues Passwort vergeben. Der Link gilt eine Stunde und funktioniert einmal.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Neues Passwort vergeben.') +
          absatz(
            `Hallo ${options.firstName}, über diesen Link setzt du ein neues Passwort.`,
          ),
        knopf(options.resetUrl, 'Neues Passwort vergeben'),
        ersatzlink(options.resetUrl),
        hinweis(
          'Das warst du nicht?',
          'Dann ignoriere diese Mail — dein bisheriges Passwort bleibt unverändert. Der Link gilt eine Stunde.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Anmeldelink statt Passwort.
   *
   * Der Link steht auch im Klartext darunter: manche Postfaecher zeigen
   * kein HTML, und ein Anmeldeweg, den man nicht kopieren kann, ist fuer
   * diese Leute keiner.
   */
  async sendLoginMagicLinkEmail(options: {
    to: string;
    firstName: string;
    loginUrl: string;
    minutesValid: number;
  }): Promise<boolean> {
    const subject = 'Dein Anmeldelink für OpenEOS';
    const html = rahmen({
      kontext: 'Anmeldung',
      titel: 'OpenEOS — Dein Anmeldelink',
      preheader: `Ein Klick und du bist drin — ohne Passwort. Der Link gilt ${options.minutesValid} Minuten.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Hier ist dein Anmeldelink.') +
          absatz(
            `Hallo ${options.firstName}, ein Klick und du bist im OpenEOS-Admin — ganz ohne Passwort. Der Link funktioniert einmal und gilt ${options.minutesValid} Minuten.`,
          ),
        knopf(options.loginUrl, 'Jetzt anmelden'),
        ersatzlink(options.loginUrl),
        hinweis(
          'Das warst du nicht?',
          'Dann ignoriere diese Mail — ohne Klick passiert nichts.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Hinweis: Die Anmeldung mit Passwort pausiert nach mehreren falschen
   * Passwoertern. Laufende Sitzungen und der Anmeldelink bleiben.
   */
  async sendLoginLockedEmail(options: {
    to: string;
    firstName: string;
    minutes: number;
    loginUrl: string;
    resetUrl: string;
  }): Promise<boolean> {
    const subject = 'Mehrere falsche Passwörter bei deinem OpenEOS-Konto';
    const html = rahmen({
      kontext: 'Anmeldung',
      titel: 'OpenEOS — Anmeldung mit Passwort pausiert',
      preheader: `Nach mehreren falschen Passwörtern pausiert die Anmeldung mit Passwort für ${options.minutes} Minuten.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Mehrere falsche Passwörter.') +
          absatz(
            `Hallo ${options.firstName}, bei deinem Konto wurde mehrmals ein falsches Passwort eingegeben. Die Anmeldung mit Passwort pausiert deshalb für ${options.minutes} Minuten. Angemeldete Geräte bleiben angemeldet, und mit dem Anmeldelink per E-Mail kommst du jederzeit rein.`,
          ),
        knopf(options.loginUrl, 'Zur Anmeldung'),
        hinweis(
          'Das warst nicht du?',
          `Dann ändere vorsichtshalber dein Passwort: ${options.resetUrl}`,
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendTwoFactorOtpEmail(options: {
    to: string;
    code: string;
    /** Purpose-specific copy — kept generic to avoid importing EmailOtpPurpose into this module. */
    context: 'setup' | 'login';
  }): Promise<boolean> {
    const subject =
      options.context === 'setup'
        ? 'Bestätigungscode für die Einrichtung der Zwei-Faktor-Authentifizierung'
        : 'Dein Anmeldecode für OpenEOS';
    const intro =
      options.context === 'setup'
        ? 'Verwende den folgenden Code, um die E-Mail-Zwei-Faktor-Authentifizierung für dein Konto einzurichten:'
        : 'Verwende den folgenden Code, um dich bei OpenEOS anzumelden:';
    const html = rahmen({
      kontext: 'Bestätigungscode',
      titel: 'OpenEOS — Bestätigungscode',
      preheader: `Dein Code: ${options.code}. Gültig für 5 Minuten.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Dein Bestätigungscode.') + absatz(intro),
        codeBlock(options.code),
        hinweis(
          'Nicht angefordert?',
          'Dann ignoriere diese Mail. Ohne diesen Code kommt niemand hinein. Der Code gilt 5 Minuten.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendAdminRegistrationNotification(options: {
    to: string;
    name: string;
    email: string;
    registeredAt: Date;
  }): Promise<boolean> {
    const subject = 'Neue Registrierung bei OpenEOS';
    const timestamp = options.registeredAt.toLocaleString('de-DE', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    const html = rahmen({
      kontext: 'Neues Konto',
      titel: 'OpenEOS — Neue Registrierung',
      preheader: `${options.name} hat sich registriert.`,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Neue Registrierung.') +
          absatz('Jemand hat sich gerade ein OpenEOS-Konto angelegt.'),
        datenblock('Konto', [
          ['Name', options.name],
          ['E-Mail', options.email],
          ['Zeitpunkt', timestamp],
        ]),
        knopf(`${this.appUrl}/admin/users`, 'Im Adminbereich ansehen'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendAdminOrganizationCreatedNotification(options: {
    to: string;
    organizationName: string;
    creatorEmail: string;
    createdAt: Date;
  }): Promise<boolean> {
    const subject = 'Neue Organisation bei OpenEOS';
    const timestamp = options.createdAt.toLocaleString('de-DE', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
    const html = rahmen({
      kontext: 'Neue Organisation',
      titel: 'OpenEOS — Neue Organisation',
      preheader: `${options.organizationName} wurde angelegt.`,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Neue Organisation.') +
          absatz('Es wurde gerade eine Organisation angelegt.'),
        datenblock('Organisation', [
          ['Name', options.organizationName],
          ['Erstellt von', options.creatorEmail],
          ['Zeitpunkt', timestamp],
        ]),
        knopf(`${this.appUrl}/admin/organizations`, 'Im Adminbereich ansehen'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendAdminEventOrderedNotification(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    priceCharged: number;
    paymentMethod: 'invoice' | 'stripe';
    billingAddress?: {
      name?: string;
      company?: string;
      street: string;
      zip: string;
      city: string;
      country: string;
    };
    /** Auf Rechnung ueber Stripe: Nummer und Faelligkeit der Stripe-Rechnung. */
    invoice?: { number: string | null; dueAt: Date | null } | null;
  }): Promise<boolean> {
    const perRechnung = options.paymentMethod === 'invoice';
    const subject = perRechnung
      ? 'Neue Veranstaltungs-Bestellung (auf Rechnung)'
      : 'Veranstaltung bezahlt (Stripe)';
    const einleitung = perRechnung
      ? options.invoice
        ? 'Eine Organisation hat soeben eine Veranstaltung auf Rechnung bestellt. Stripe hat die Rechnung ausgestellt und verschickt – es ist nichts von Hand zu stellen:'
        : 'Eine Organisation hat soeben eine Veranstaltung auf Rechnung bestellt:'
      : 'Eine Organisation hat soeben eine Veranstaltung über Stripe bezahlt:';
    const invoiceRow = options.invoice
      ? `<tr><td style="padding: 6px 0; color: #666;">Rechnung:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.invoice.number ?? '–')}</strong>${
          options.invoice.dueAt
            ? ` (zahlbar bis ${options.invoice.dueAt.toLocaleDateString('de-DE', { dateStyle: 'medium' })})`
            : ''
        }</td></tr>`
      : '';
    const dateLabel = options.eventDate
      ? options.eventDate.toLocaleDateString('de-DE', { dateStyle: 'medium' })
      : '–';
    const priceLabel = formatMoney(
      options.priceCharged,
      currencyOf(PLATFORM_CURRENCY),
    );
    const addr = options.billingAddress;
    const addressLine = addr
      ? [
          addr.company,
          addr.name,
          addr.street,
          `${addr.zip} ${addr.city}`,
          addr.country,
        ]
          .filter((teil) => teil && teil.trim())
          .join(', ')
      : '';
    const addressRow = addressLine
      ? `<tr><td style="padding: 6px 0; color: #666;">Rechnungsadresse:</td><td style="padding: 6px 0;"><strong>${escapeHtml(addressLine)}</strong></td></tr>`
      : '';
    const html = this.getBaseTemplate(`
      <h1>${subject}</h1>
      <p>${einleitung}</p>
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr><td style="padding: 6px 0; color: #666;">Organisation:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.organizationName)}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">Veranstaltung:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.eventName)}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">Datum:</td><td style="padding: 6px 0;"><strong>${dateLabel}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">Preis:</td><td style="padding: 6px 0;"><strong>${priceLabel}</strong></td></tr>
        ${invoiceRow}
        ${addressRow}
      </table>
    `);

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Bestaetigung an die Organisation: die Freischaltung ist storniert.
   *
   * Nennt Betrag, Rueckweg und Dauer ausdruecklich. Bei Lastschrift ist
   * das mehr als Hoeflichkeit: wer nicht weiss, dass das Geld unterwegs
   * ist, laesst die Lastschrift bei der Bank zurueckgehen — und bekommt
   * den Betrag dann doppelt.
   */
  async sendEventUnlockCancelledEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    timeZone: string;
    amount: number;
    currency: string;
    via: 'stripe' | 'invoice';
    creditNoteNumber: string | null;
    /** Auf Rechnung ueber Stripe: offene Rechnung storniert (void). */
    invoiceVoided?: boolean;
    /** Auf Rechnung ueber Stripe: wie das Geld zurueckgeht. */
    refundVia?: EventRefundVia | null;
    invoiceNumber?: string | null;
  }): Promise<boolean> {
    const subject = `Freischaltung storniert – ${options.eventName}`;
    const betrag = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: options.currency || 'EUR',
    }).format(options.amount);
    const beginn = options.eventDate
      ? new Intl.DateTimeFormat('de-DE', {
          dateStyle: 'medium',
          timeZone: options.timeZone,
        }).format(options.eventDate)
      : '–';

    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      ['Beginn', beginn],
      [
        options.via === 'stripe' ||
        options.refundVia === 'credit_note_refund' ||
        options.refundVia === 'credit_note_out_of_band'
          ? 'Erstattung'
          : 'Betrag',
        betrag,
      ],
    ];
    if (options.invoiceNumber) {
      zeilen.push(['Rechnung', options.invoiceNumber]);
    }
    if (options.creditNoteNumber) {
      zeilen.push(['Stornorechnung', options.creditNoteNumber]);
    }

    const rueckweg = rueckwegText(options, false);

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader:
        options.via === 'stripe'
          ? `Storniert: ${betrag} gehen an dich zurück.`
          : 'Storniert: die Bestellung auf Rechnung ist aufgehoben.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Freischaltung storniert.') +
          absatz(
            `Die Freischaltung von „${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} ist storniert.`,
          ),
        datenblock('Storno', zeilen),
        absatz(rueckweg),
        options.refundVia === 'credit_note_refund'
          ? hinweis(
              'Per Überweisung bezahlt?',
              'Dann schickt dir Stripe eine E-Mail, in der du die Bankverbindung für die Rücküberweisung angibst. Ohne diese Angabe kann der Betrag nicht zurückfließen.',
            )
          : null,
        absatz(
          'Die Veranstaltung läuft im Testmodus weiter, deine Einrichtung bleibt. Du kannst sie jederzeit erneut freischalten; der Preis wird dann neu berechnet.',
        ),
        knopf(`${this.appUrl}/events`, 'Zu den Veranstaltungen'),
        hinweis(
          'Das warst nicht du?',
          'Dann melde dich bitte umgehend beim Support.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /** Hinweis an den Betreiber: eine Freischaltung wurde storniert. */
  async sendAdminEventUnlockCancelledNotification(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    amount: number;
    via: 'stripe' | 'invoice';
    initiatedBy: 'organization' | 'platform';
    creditNoteNumber: string | null;
    manualCreditNoteRequired: boolean;
    invoiceNote: string | null;
    /** Kulanz: Erstattung, die Freischaltung bleibt. Standard: Storno. */
    kind?: 'cancellation' | 'goodwill';
    /** Begruendung der Plattform. */
    reason?: string | null;
    /** Auf Rechnung ueber Stripe: Rechnung, Stornoweg. */
    invoiceNumber?: string | null;
    invoiceVoided?: boolean;
    refundVia?: EventRefundVia | null;
  }): Promise<boolean> {
    const kulanz = options.kind === 'goodwill';
    const subject = kulanz
      ? options.via === 'stripe'
        ? 'Kulanzerstattung (Stripe)'
        : 'Kulanzgutschrift (auf Rechnung)'
      : options.via === 'stripe'
        ? 'Freischaltung storniert (Stripe-Erstattung)'
        : 'Freischaltung storniert (auf Rechnung)';
    const zeilen: [string, string][] = [
      ['Organisation', options.organizationName],
      ['Veranstaltung', options.eventName],
      [
        'Beginn',
        options.eventDate
          ? options.eventDate.toLocaleDateString('de-DE', {
              dateStyle: 'medium',
            })
          : '–',
      ],
      ['Betrag', formatMoney(options.amount, currencyOf(PLATFORM_CURRENCY))],
      [
        'Storniert von',
        options.initiatedBy === 'platform' ? 'Plattform-Admin' : 'Organisation',
      ],
    ];
    if (options.invoiceNumber) {
      zeilen.push([
        'Rechnung',
        options.invoiceVoided
          ? `${options.invoiceNumber} (storniert)`
          : options.invoiceNumber,
      ]);
    }
    if (options.creditNoteNumber) {
      zeilen.push(['Stornorechnung', options.creditNoteNumber]);
    }
    if (options.refundVia === 'credit_note_open') {
      zeilen.push(['Erstattung', 'Gutschrift auf die offene Rechnung']);
    }
    if (options.invoiceNote) {
      zeilen.push(['Rechnungsvermerk', options.invoiceNote]);
    }
    if (options.reason) {
      zeilen.push(['Grund', options.reason]);
    }
    if (kulanz) {
      zeilen.push(['Freischaltung', 'bleibt bestehen']);
    }

    const html = rahmen({
      kontext: 'Betrieb',
      titel: `OpenEOS — ${subject}`,
      preheader: `${options.organizationName}: ${options.eventName}`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(subject),
        datenblock(kulanz ? 'Kulanz' : 'Storno', zeilen),
        options.manualCreditNoteRequired
          ? hinweis(
              kulanz ? 'Gutschrift stellen' : 'Stornorechnung stellen',
              kulanz
                ? 'Die Rechnung zu dieser Bestellung war schon gestellt. Bitte über den Betrag eine Gutschrift (Teilstorno) ausstellen und einen bereits gezahlten Anteil zurücküberweisen.'
                : 'Die Rechnung zu dieser Bestellung war schon gestellt. Bitte eine Stornorechnung dazu ausstellen und einen bereits gezahlten Betrag zurücküberweisen.',
            )
          : options.refundVia === 'credit_note_out_of_band'
            ? hinweis(
                'Zurücküberweisen',
                'Die Rechnung war außerhalb von Stripe bezahlt (als bezahlt markiert). Stripe hat die Gutschrift ausgestellt, erstattet aber nichts — bitte den Betrag selbst zurücküberweisen.',
              )
            : null,
        knopf(`${this.appUrl}/admin/events`, 'Im Adminbereich ansehen'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Kulanzerstattung an die Organisation: ein Teil oder der ganze Betrag
   * geht zurueck, die Freischaltung bleibt bestehen.
   */
  async sendEventGoodwillRefundEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    amount: number;
    currency: string;
    via: 'stripe' | 'invoice';
    creditNoteNumber: string | null;
    refundVia?: EventRefundVia | null;
    invoiceNumber?: string | null;
  }): Promise<boolean> {
    const subject = `Erstattung – ${options.eventName}`;
    const betrag = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: options.currency || 'EUR',
    }).format(options.amount);

    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      [
        options.via === 'stripe' || options.refundVia === 'credit_note_refund'
          ? 'Erstattung'
          : 'Gutschrift',
        betrag,
      ],
    ];
    if (options.invoiceNumber) {
      zeilen.push(['Rechnung', options.invoiceNumber]);
    }
    if (options.creditNoteNumber) {
      zeilen.push(['Gutschrift', options.creditNoteNumber]);
    }

    const rueckweg = rueckwegText(options, true);

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader: `${betrag} gehen an dich zurück.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Wir erstatten dir einen Betrag.') +
          absatz(
            `Für „${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} erstatten wir dir aus Kulanz ${betrag}.`,
          ),
        datenblock('Erstattung', zeilen),
        absatz(rueckweg),
        options.refundVia === 'credit_note_refund'
          ? hinweis(
              'Per Überweisung bezahlt?',
              'Dann schickt dir Stripe eine E-Mail, in der du die Bankverbindung für die Rücküberweisung angibst. Ohne diese Angabe kann der Betrag nicht zurückfließen.',
            )
          : null,
        absatz(
          'Deine Freischaltung bleibt bestehen; Bestellungen und Auswertungen der Veranstaltung bleiben unverändert.',
        ),
        knopf(`${this.appUrl}/events`, 'Zu den Veranstaltungen'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Bestaetigung an die Organisation: auf Rechnung freigeschaltet. Die
   * Rechnung selbst kommt von Stripe (eigene Mail mit PDF und
   * Zahlungslink); hier steht, dass die Veranstaltung schon frei ist, und
   * der Link auf dieselbe Rechnungsseite.
   */
  async sendEventInvoiceIssuedEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    timeZone: string;
    amount: number;
    currency: string;
    invoiceNumber: string | null;
    dueAt: Date | null;
    hostedUrl: string | null;
  }): Promise<boolean> {
    const subject = `Freigeschaltet – Rechnung für ${options.eventName}`;
    const betrag = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: options.currency || 'EUR',
    }).format(options.amount);
    const datum = new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'medium',
      timeZone: options.timeZone,
    });
    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      ['Beginn', options.eventDate ? datum.format(options.eventDate) : '–'],
      ['Betrag', betrag],
    ];
    if (options.invoiceNumber) {
      zeilen.push(['Rechnung', options.invoiceNumber]);
    }
    if (options.dueAt) {
      zeilen.push(['Zahlbar bis', datum.format(options.dueAt)]);
    }

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader: `„${options.eventName}“ ist freigeschaltet. Die Rechnung über ${betrag} kommt getrennt von Stripe.`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Freigeschaltet. Die Rechnung folgt.') +
          absatz(
            `„${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} ist auf Rechnung freigeschaltet – du kannst sofort loslegen.`,
          ),
        datenblock('Freischaltung', zeilen),
        absatz(
          'Die Rechnung stellt unser Zahlungsdienstleister Stripe aus. Sie kommt in einer eigenen E-Mail mit PDF, Bankverbindung für die Überweisung und einem Link, über den du auch per Karte oder Lastschrift bezahlen kannst. Gib bei einer Überweisung bitte die Rechnungsnummer als Verwendungszweck an.',
        ),
        absatz(VAT_EXEMPT_NOTE),
        options.hostedUrl
          ? knopf(options.hostedUrl, 'Rechnung ansehen und bezahlen')
          : knopf(`${this.appUrl}/invoices`, 'Zu den Rechnungen'),
        options.hostedUrl ? ersatzlink(options.hostedUrl) : null,
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * An die Organisation: die Zahlung der Rechnung ueber die Rechnungsseite
   * ist gescheitert. Die Rechnung bleibt offen, die Freischaltung bleibt.
   */
  async sendEventInvoicePaymentFailedEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    invoiceNumber: string | null;
    amount: number;
    currency: string;
    dueAt: Date | null;
    hostedUrl: string | null;
    failureReason: string | null;
  }): Promise<boolean> {
    const subject = `Zahlung der Rechnung fehlgeschlagen – ${options.eventName}`;
    const betrag = new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: options.currency || 'EUR',
    }).format(options.amount);
    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      ['Rechnung', options.invoiceNumber ?? '–'],
      ['Offen', betrag],
    ];
    if (options.dueAt) {
      zeilen.push([
        'Zahlbar bis',
        new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium' }).format(
          options.dueAt,
        ),
      ]);
    }
    if (options.failureReason) {
      zeilen.push(['Grund', options.failureReason]);
    }

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader:
        'Die Rechnung ist weiterhin offen – bitte versuche es noch einmal.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Zahlung fehlgeschlagen.') +
          absatz(
            `Die Zahlung der Rechnung für „${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} konnte nicht abgeschlossen werden. Es wurde nichts abgebucht.`,
          ),
        datenblock('Rechnung', zeilen),
        absatz(
          'Die Rechnung bleibt offen, deine Freischaltung bleibt bestehen. Du kannst über die Rechnungsseite erneut bezahlen – per Karte, Lastschrift oder Überweisung auf die dort genannte Bankverbindung.',
        ),
        options.hostedUrl
          ? knopf(options.hostedUrl, 'Rechnung bezahlen')
          : knopf(`${this.appUrl}/invoices`, 'Zu den Rechnungen'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * An die Organisation: Stripe hat die Rechnung storniert oder
   * abgeschrieben. Ohne Bestellungen ist die Freischaltung damit aufgehoben
   * (Testmodus), mit Bestellungen bleibt sie — dann meldet sich der
   * Betreiber.
   */
  async sendEventInvoiceClosedEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    timeZone: string;
    invoiceNumber: string | null;
    reason: 'void' | 'uncollectible';
    activationReleased: boolean;
  }): Promise<boolean> {
    const subject = options.activationReleased
      ? `Rechnung storniert, Freischaltung aufgehoben – ${options.eventName}`
      : `Rechnung storniert – ${options.eventName}`;
    const beginn = options.eventDate
      ? new Intl.DateTimeFormat('de-DE', {
          dateStyle: 'medium',
          timeZone: options.timeZone,
        }).format(options.eventDate)
      : '–';
    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      ['Beginn', beginn],
      ['Rechnung', options.invoiceNumber ?? '–'],
      [
        'Stand',
        options.reason === 'void'
          ? 'storniert'
          : 'als uneinbringlich geschlossen',
      ],
    ];

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader: options.activationReleased
        ? 'Die Rechnung ist aufgehoben, die Veranstaltung läuft im Testmodus weiter.'
        : 'Die Rechnung ist aufgehoben, deine Freischaltung bleibt vorerst bestehen.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Rechnung aufgehoben.') +
          absatz(
            `Die Rechnung zur Freischaltung von „${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} wurde aufgehoben. Du musst sie nicht mehr bezahlen.`,
          ),
        datenblock('Rechnung', zeilen),
        absatz(
          options.activationReleased
            ? 'Die Freischaltung ist damit aufgehoben: Die Veranstaltung läuft im Testmodus weiter, deine Einrichtung bleibt. Du kannst sie jederzeit erneut freischalten; der Preis wird dann neu berechnet.'
            : 'In der Veranstaltung gibt es schon Bestellungen, deshalb bleibt die Freischaltung bestehen. Wie es mit der Abrechnung weitergeht, klärt der Support mit dir.',
        ),
        knopf(`${this.appUrl}/events`, 'Zu den Veranstaltungen'),
        hinweis(
          'Fragen dazu?',
          'Dann melde dich beim Support – wir helfen weiter.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * An die Organisation: eine begonnene Online-Zahlung ist nicht
   * zustande gekommen (Zahlungsseite abgelaufen oder Lastschrift
   * gescheitert). Die Veranstaltung ist wieder "nicht freigeschaltet" und
   * kann erneut freigeschaltet werden.
   */
  async sendEventCheckoutNotCompletedEmail(options: {
    to: string;
    organizationName: string;
    eventName: string;
    eventDate: Date | null;
    timeZone: string;
    reason: 'expired' | 'payment_failed';
    failureReason: string | null;
  }): Promise<boolean> {
    const subject = `Zahlung nicht abgeschlossen – ${options.eventName}`;
    const beginn = options.eventDate
      ? new Intl.DateTimeFormat('de-DE', {
          dateStyle: 'medium',
          timeZone: options.timeZone,
        }).format(options.eventDate)
      : '–';

    const zeilen: [string, string][] = [
      ['Veranstaltung', options.eventName],
      ['Beginn', beginn],
      [
        'Stand',
        options.reason === 'payment_failed'
          ? 'Lastschrift nicht eingelöst'
          : 'Zahlungsseite abgelaufen',
      ],
    ];
    if (options.reason === 'payment_failed' && options.failureReason) {
      zeilen.push(['Grund laut Bank', options.failureReason]);
    }

    const erklaerung =
      options.reason === 'payment_failed'
        ? 'Die Lastschrift für die Freischaltung konnte nicht eingezogen werden. Es wurde nichts abgebucht.'
        : 'Die Zahlung für die Freischaltung wurde nicht abgeschlossen, die Zahlungsseite ist inzwischen abgelaufen. Es wurde nichts abgebucht.';

    const html = rahmen({
      kontext: 'Freischaltung',
      titel: `OpenEOS — ${subject}`,
      preheader:
        'Zahlung nicht abgeschlossen – du kannst die Veranstaltung erneut freischalten.',
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Zahlung nicht abgeschlossen.') +
          absatz(
            `${erklaerung} „${options.eventName}“${options.organizationName ? ` (${options.organizationName})` : ''} ist deshalb noch nicht freigeschaltet.`,
          ),
        datenblock('Freischaltung', zeilen),
        absatz(
          options.reason === 'payment_failed'
            ? 'Du kannst die Veranstaltung erneut freischalten – am besten mit einem anderen Konto oder per Karte. Deine Einrichtung bleibt erhalten.'
            : 'Du kannst die Veranstaltung jederzeit erneut freischalten. Deine Einrichtung bleibt erhalten.',
        ),
        knopf(`${this.appUrl}/events`, 'Veranstaltung freischalten'),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Warnung an den Betreiber zur Abrechnung: Rueckbuchung (Dispute),
   * doppelte Zahlung o. ae. Ein Datenblock, ein Hinweis, was zu tun ist.
   */
  async sendAdminBillingAlert(options: {
    to: string;
    subject: string;
    intro: string;
    rows: [string, string][];
    todo: { title: string; text: string } | null;
  }): Promise<boolean> {
    const html = rahmen({
      kontext: 'Betrieb',
      titel: `OpenEOS — ${options.subject}`,
      preheader: options.intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(options.subject),
        absatz(options.intro),
        datenblock('Details', options.rows),
        options.todo ? hinweis(options.todo.title, options.todo.text) : null,
        knopf(`${this.appUrl}/admin/events`, 'Im Adminbereich ansehen'),
      ),
    });

    return this.sendEmail({
      to: options.to,
      subject: options.subject,
      html,
    });
  }

  /**
   * Hinweis an die Admins einer Organisation zur Cloud-TSE (Ausfall,
   * gescheiterte Anlage, aktiviert, deaktiviert). Text kommt vom
   * TSE-Modul; hier nur der Rahmen.
   */
  async sendTseNoticeEmail(options: {
    to: string;
    subject: string;
    intro: string;
    rows: [string, string][];
    todo: { title: string; text: string } | null;
  }): Promise<boolean> {
    const html = rahmen({
      kontext: 'Cloud-TSE',
      titel: `OpenEOS — ${options.subject}`,
      preheader: options.intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(options.subject),
        absatz(options.intro),
        datenblock('Details', options.rows),
        options.todo ? hinweis(options.todo.title, options.todo.text) : null,
        knopf(`${this.appUrl}/integrations/tse`, 'Cloud-TSE ansehen'),
      ),
    });
    return this.sendEmail({ to: options.to, subject: options.subject, html });
  }

  /**
   * Ein Webhook wurde nach zu vielen Fehlversuchen in Folge abgeschaltet
   * (WebhookDeliveryService). Geht an alle Admins der Organisation.
   */
  async sendWebhookDisabledEmail(options: {
    to: string;
    organizationName: string;
    url: string;
    failures: number;
    failingSince: Date | null;
    settingsPath: string;
  }): Promise<boolean> {
    const subject = 'Webhook abgeschaltet';
    const seit = options.failingSince
      ? `${new Intl.DateTimeFormat('de-DE', {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'Europe/Berlin',
        }).format(options.failingSince)} Uhr`
      : '–';
    const intro = `Der Webhook${options.organizationName ? ` von ${options.organizationName}` : ''} hat seit längerer Zeit keine Zustellung mehr angenommen. Wir haben ihn deshalb abgeschaltet; neue Ereignisse werden nicht mehr gesendet.`;
    const html = rahmen({
      kontext: 'Webhooks',
      titel: `OpenEOS — ${subject}`,
      preheader: intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(subject),
        absatz(intro),
        datenblock('Details', [
          ['Ziel', options.url],
          ['Fehlversuche in Folge', String(options.failures)],
          ['Fehler seit', seit],
        ]),
        hinweis(
          'Was du tun solltest',
          'Prüfe, ob der Empfänger erreichbar ist und mit einem Status 2xx antwortet. Danach kannst du den Webhook in den Einstellungen wieder einschalten und verpasste Zustellungen im Protokoll erneut senden.',
        ),
        knopf(`${this.appUrl}${options.settingsPath}`, 'Webhooks öffnen'),
      ),
    });
    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Warnung an den Betreiber zur Cloud-TSE (Monatsende-Abmeldung
   * ueberfaellig, Gesundheitspruefung). Fuehrt zur Super-Admin-Liste.
   */
  async sendTsePlatformAlertEmail(options: {
    to: string;
    subject: string;
    intro: string;
    rows: [string, string][];
    todo: { title: string; text: string } | null;
  }): Promise<boolean> {
    const html = rahmen({
      kontext: 'Betrieb',
      titel: `OpenEOS — ${options.subject}`,
      preheader: options.intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(options.subject),
        absatz(options.intro),
        datenblock('Details', options.rows),
        options.todo ? hinweis(options.todo.title, options.todo.text) : null,
        knopf(`${this.appUrl}/admin/tse`, 'TSE-Übersicht öffnen'),
      ),
    });
    return this.sendEmail({ to: options.to, subject: options.subject, html });
  }

  /** Warnung an den Betreiber: Kassenmeldung fehlgeschlagen oder ueberfaellig. */
  async sendTaxOfficeNotificationAlertEmail(options: {
    to: string;
    subject: string;
    intro: string;
    rows: [string, string][];
  }): Promise<boolean> {
    const html = rahmen({
      kontext: 'Betrieb',
      titel: `OpenEOS — ${options.subject}`,
      preheader: options.intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(options.subject),
        absatz(options.intro),
        datenblock('Details', options.rows),
        knopf(`${this.appUrl}/admin/kassenmeldung`, 'Kassenmeldungen öffnen'),
      ),
    });
    return this.sendEmail({ to: options.to, subject: options.subject, html });
  }

  /** Hinweis an den Betreiber: eine Storno-Erstattung ist gescheitert. */
  async sendAdminEventRefundFailedNotification(options: {
    to: string;
    eventName: string;
    organizationId: string;
    amount: number;
    refundId: string;
    failureReason: string | null;
  }): Promise<boolean> {
    const subject = 'Erstattung eines Stornos fehlgeschlagen';
    const html = rahmen({
      kontext: 'Betrieb',
      titel: `OpenEOS — ${subject}`,
      preheader: `${options.eventName}: Erstattung bitte manuell klären`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(subject),
        absatz(
          'Stripe konnte eine Erstattung nach einem Storno nicht ausführen. Das Geld liegt wieder auf dem Stripe-Konto; die Organisation hat es nicht erhalten.',
        ),
        datenblock('Erstattung', [
          ['Veranstaltung', options.eventName],
          ['Organisation', options.organizationId],
          [
            'Betrag',
            formatMoney(options.amount, currencyOf(PLATFORM_CURRENCY)),
          ],
          ['Stripe-Erstattung', options.refundId],
          ['Grund', options.failureReason ?? 'unbekannt'],
        ]),
        hinweis(
          'Bitte manuell erstatten',
          'Kontakt mit der Organisation aufnehmen und den Betrag auf anderem Weg zurückzahlen.',
        ),
      ),
    });

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Antwort des Supports an den Fragesteller.
   *
   * Bis hierher lief die Benachrichtigung nur in eine Richtung: wer eine
   * Anfrage schrieb, loeste eine Mail an den Support aus — die Antwort
   * darauf erreichte niemanden. Der Fragesteller sah sie nur, wenn er von
   * sich aus den Chat oeffnete. Ein Kunde hat auf diese Weise zwei
   * Antworten nie zu Gesicht bekommen.
   *
   * Bewusst nur ein Auszug und ein Link statt der ganzen Antwort: der
   * Verlauf gehoert in den Chat, wo er vollstaendig steht und
   * weitergeschrieben werden kann.
   */
  async sendSupportReplyNotification(options: {
    to: string;
    recipientName: string;
    preview: string;
  }): Promise<boolean> {
    const subject = 'Antwort auf deine Support-Anfrage';
    const html = this.getBaseTemplate(`
      <h1>Wir haben geantwortet</h1>
      <p>Hallo ${escapeHtml(options.recipientName)},</p>
      <p>auf deine Support-Anfrage gibt es eine Antwort:</p>
      <p style="background: #f5f5f5; border-radius: 6px; padding: 12px 16px; color: #333;">${escapeHtmlMitUmbruechen(options.preview)}</p>
      <p style="margin: 24px 0;">
        <a href="${this.appUrl}/support" style="background: #111; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none;">Antwort im Support-Chat lesen</a>
      </p>
      <p style="color: #666; font-size: 14px;">Dort kannst du direkt zurückschreiben.</p>
    `);

    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Fallback when Zammad stays unreachable: the request goes to the support
   * address as a plain mail with Reply-To set to the customer, so the team
   * can answer it like any other mail. Contains the full text including
   * the context block — nothing must be lost.
   */
  async sendSupportFallbackMail(options: {
    to: string;
    replyTo: string;
    subject: string;
    text: string;
  }): Promise<boolean> {
    const html = this.getBaseTemplate(`
      <h1>${escapeHtml(options.subject)}</h1>
      <p style="color: #666; font-size: 14px;">Das Ticketsystem war nicht erreichbar. Antworte direkt auf diese Mail – sie geht an ${escapeHtml(options.replyTo)}.</p>
      <p style="background: #f5f5f5; border-radius: 6px; padding: 12px 16px; color: #333;">${escapeHtmlMitUmbruechen(options.text)}</p>
    `);
    return this.sendEmail({
      to: options.to,
      replyTo: options.replyTo,
      subject: options.subject,
      html,
      text: options.text,
    });
  }

  async sendAdminSupportMessageNotification(options: {
    to: string;
    organizationName: string;
    senderName: string;
    /** Reply-To: answering the mail reaches the member directly. */
    senderEmail?: string;
    preview: string;
    priority: boolean;
  }): Promise<boolean> {
    const subject = `${options.priority ? '🚨 ' : ''}Neue Support-Anfrage: ${options.organizationName}`;
    const html = this.getBaseTemplate(`
      <h1>Neue Support-Anfrage${options.priority ? ' (Priority)' : ''}</h1>
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr><td style="padding: 6px 0; color: #666;">Organisation:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.organizationName)}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">Von:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.senderName)}</strong></td></tr>
      </table>
      <p style="background: #f5f5f5; border-radius: 6px; padding: 12px 16px; color: #333;">${escapeHtml(options.preview)}</p>
      <p style="color: #666; font-size: 14px;">Antworten kannst du im Super-Admin-Bereich unter Support.</p>
    `);

    return this.sendEmail({
      to: options.to,
      subject,
      html,
      replyTo: options.senderEmail,
    });
  }

  // ============ Inhaltsmeldungen (Art. 16/17 DSA) ============

  /** Eingangsbestaetigung an den Meldenden (Art. 16 Abs. 4 DSA). */
  async sendContentReportReceipt(options: {
    to: string;
    name: string;
    url: string;
    reason: string;
    description: string;
    receivedAt: Date;
    contactEmail: string | null;
  }): Promise<boolean> {
    const subject = 'Deine Meldung ist bei uns eingegangen';
    const eingang = `${new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'medium',
      timeStyle: 'medium',
      timeZone: 'Europe/Berlin',
    }).format(options.receivedAt)} Uhr`;
    const intro = `Hallo ${options.name}, danke für deine Meldung. Wir prüfen den gemeldeten Inhalt sorgfältig und ohne unnötige Verzögerung und teilen dir unsere Entscheidung per E-Mail mit.`;
    const html = rahmen({
      kontext: 'Inhalt melden',
      titel: `OpenEOS — ${subject}`,
      preheader: intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(subject),
        absatz(intro),
        datenblock('Deine Meldung', [
          ['Fundstelle', options.url],
          ['Grund', options.reason],
          ['Eingegangen am', eingang],
        ]),
        zitat(options.description),
        options.contactEmail
          ? absatz(
              `Fragen oder Ergänzungen schickst du an ${options.contactEmail} (Deutsch oder Englisch).`,
            )
          : null,
      ),
    });
    return this.sendEmail({
      to: options.to,
      subject,
      html,
      replyTo: options.contactEmail ?? undefined,
      redactRecipient: true,
    });
  }

  /** Neue Meldung an den Betreiber — nicht abbestellbar. */
  async sendAdminContentReportNotification(options: {
    to: string;
    url: string;
    reason: string;
    description: string;
    reporterName: string;
    reporterEmail: string;
    targetType: string;
    adminPath: string;
  }): Promise<boolean> {
    const subject = 'Neue Inhaltsmeldung (DSA)';
    const ziel: Record<string, string> = {
      shop: 'Shop einer Veranstaltung',
      helper_page: 'Helferseite',
      unknown: 'nicht zugeordnet',
    };
    const html = rahmen({
      kontext: 'Inhalt melden',
      titel: `OpenEOS — ${subject}`,
      preheader: `${options.reason}: ${options.url}`,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift(subject),
        absatz(
          'Über das Formular „Inhalt melden“ ist eine Meldung eingegangen. Prüfe sie zügig und teile dem Meldenden die Entscheidung mit; wird ein Inhalt eingeschränkt, bekommt der Verein eine Begründung.',
        ),
        datenblock('Meldung', [
          ['Fundstelle', options.url],
          ['Seite', ziel[options.targetType] ?? options.targetType],
          ['Grund', options.reason],
          [
            'Gemeldet von',
            `${options.reporterName} <${options.reporterEmail}>`,
          ],
        ]),
        zitat(options.description),
        knopf(`${this.appUrl}${options.adminPath}`, 'Meldung öffnen'),
      ),
    });
    return this.sendEmail({ to: options.to, subject, html });
  }

  /**
   * Entscheidung an den Meldenden (Art. 16 Abs. 5 DSA) bzw. Begruendung an
   * die Admins des Vereins (Art. 17 DSA). Eine Mail je Empfaenger.
   */
  async sendContentReportDecision(options: {
    to: string[];
    audience: 'reporter' | 'organization';
    name: string | null;
    rows: [string, string][];
    contactEmail: string | null;
  }): Promise<boolean> {
    const reporter = options.audience === 'reporter';
    const subject = reporter
      ? 'Entscheidung zu deiner Meldung'
      : 'Begründung: Maßnahme zu einem Inhalt eures Vereins';
    const intro = reporter
      ? `Hallo${options.name ? ` ${options.name}` : ''}, wir haben den von dir gemeldeten Inhalt geprüft. Hier ist unsere Entscheidung.`
      : `Zu einem öffentlichen Inhalt${options.name ? ` von ${options.name}` : ''} (Shop bzw. Helferseite) ist eine Meldung eingegangen. Wir haben ihn geprüft und begründen unsere Entscheidung nach Art. 17 des Digital Services Act. Wer gemeldet hat, nennen wir nicht.`;
    let ok = true;
    for (const to of options.to) {
      const html = rahmen({
        kontext: 'Inhalt melden',
        titel: `OpenEOS — ${subject}`,
        preheader: intro,
        empfaenger: to,
        appUrl: this.appUrl,
        inhalt: stapeln(
          ueberschrift(subject),
          absatz(intro),
          datenblock(reporter ? 'Entscheidung' : 'Begründung', options.rows),
          options.contactEmail
            ? fussnote(
                `Kontaktstelle nach Art. 11 und 12 DSA: ${options.contactEmail} (Deutsch oder Englisch).`,
              )
            : null,
        ),
      });
      const sent = await this.sendEmail({
        to,
        subject,
        html,
        replyTo: options.contactEmail ?? undefined,
        redactRecipient: reporter,
      });
      ok = ok && sent;
    }
    return ok;
  }

  async sendAdminContactRequestNotification(options: {
    to: string;
    type: 'demo' | 'contact' | 'feedback' | 'feature';
    name: string;
    email: string;
    organization?: string;
    message: string;
  }): Promise<boolean> {
    const typeLabels: Record<typeof options.type, string> = {
      demo: 'Demo-Anfrage',
      contact: 'Kontaktanfrage',
      feedback: 'Rückmeldung',
      feature: 'Funktionswunsch',
    };
    const typeLabel = typeLabels[options.type];
    const subject = `Neue ${typeLabel} über die Website`;
    const html = this.getBaseTemplate(`
      <h1>Neue ${typeLabel}</h1>
      <p style="background: #fef3c7; border-left: 4px solid #f59e0b; border-radius: 6px; padding: 10px 14px; color: #92400e; font-weight: 600;">
        🌐 Website-Anfrage — NICHT authentifiziert
      </p>
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr><td style="padding: 6px 0; color: #666;">Typ:</td><td style="padding: 6px 0;"><strong>${typeLabel}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">Name:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.name)}</strong></td></tr>
        <tr><td style="padding: 6px 0; color: #666;">E-Mail:</td><td style="padding: 6px 0;"><strong><a href="mailto:${escapeHtml(options.email)}" style="color: #2563eb;">${escapeHtml(options.email)}</a></strong></td></tr>
        ${options.organization ? `<tr><td style="padding: 6px 0; color: #666;">Organisation:</td><td style="padding: 6px 0;"><strong>${escapeHtml(options.organization)}</strong></td></tr>` : ''}
      </table>
      <p style="background: #f5f5f5; border-radius: 6px; padding: 12px 16px; color: #333; white-space: pre-wrap;">${escapeHtml(options.message)}</p>
    `);

    // Reply-To: answering the mail reaches the sender directly.
    return this.sendEmail({
      to: options.to,
      subject,
      html,
      replyTo: options.email,
    });
  }

  // ============ Organization Invitation Email Templates ============

  async sendInvitationEmail(
    email: string,
    organizationName: string,
    inviterName: string,
    acceptUrl: string,
    role: string,
  ): Promise<boolean> {
    const roleLabel = role === 'admin' ? 'Administrator' : 'Mitglied';
    const subject = `Einladung: ${organizationName}`;
    const html = this.getBaseTemplate(`
      <h1>Du wurdest eingeladen!</h1>
      <p><strong>${escapeHtml(inviterName)}</strong> hat dich als <strong>${roleLabel}</strong> zur Organisation <strong>${escapeHtml(organizationName)}</strong> eingeladen.</p>
      <p>Klicke auf den folgenden Button, um die Einladung anzunehmen:</p>
      <p style="text-align: center; margin: 30px 0;">
        <a href="${acceptUrl}" style="background: #2563eb; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600;">
          Einladung annehmen
        </a>
      </p>
      <p style="color: #666; font-size: 14px;">
        Falls der Button nicht funktioniert, kopiere diesen Link in deinen Browser:<br>
        <a href="${acceptUrl}" style="color: #2563eb;">${acceptUrl}</a>
      </p>
      <p style="color: #666; font-size: 14px;">
        Die Einladung ist 7 Tage gültig. Falls du diese Einladung nicht erwartet hast, kannst du sie ignorieren.
      </p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  // ============ Shift Registration Email Templates ============

  async sendShiftVerificationEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    shiftsSummary: string,
    verifyUrl: string,
  ): Promise<boolean> {
    const subject = `Bitte bestätige deine Anmeldung: ${shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)}!</h1>
      <p>Vielen Dank für deine Anmeldung zum <strong>${escapeHtml(shiftPlanName)}</strong>.</p>
      <p>Du hast dich für folgende Schichten angemeldet:</p>
      <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
        ${shiftsSummary}
      </div>
      <p>Bitte bestätige deine E-Mail-Adresse, indem du auf den folgenden Button klickst:</p>
      <p style="text-align: center; margin: 30px 0;">
        <a href="${verifyUrl}" style="background: #2563eb; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600;">
          E-Mail bestätigen
        </a>
      </p>
      <p style="color: #666; font-size: 14px;">
        Falls der Button nicht funktioniert, kopiere diesen Link in deinen Browser:<br>
        <a href="${verifyUrl}" style="color: #2563eb;">${verifyUrl}</a>
      </p>
      <p style="color: #666; font-size: 14px;">
        Nach der Bestätigung wird deine Anmeldung geprüft und du erhältst eine weitere E-Mail.
      </p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  // ============ Widerruf von Shop-Bestellungen (§ 356a BGB) ============

  /** Inhalt und Eingang des Widerrufs als Datenblock. */
  private widerrufZeilen(options: {
    organizationName: string;
    eventName: string;
    name: string;
    email: string;
    orderReference: string;
    message: string | null;
    receivedAt: Date;
    reference: string;
  }): [string, string][] {
    const eingang = `${new Intl.DateTimeFormat('de-DE', {
      dateStyle: 'long',
      timeStyle: 'medium',
      timeZone: 'Europe/Berlin',
    }).format(options.receivedAt)} Uhr`;
    const zeilen: [string, string][] = [
      ['Eingegangen am', eingang],
      ['Verkäufer', options.organizationName],
      ['Veranstaltung', options.eventName],
      ['Bestellnummer', options.orderReference],
      ['Name', options.name],
      ['E-Mail', options.email],
    ];
    if (options.message) zeilen.push(['Weitere Angaben', options.message]);
    zeilen.push(['Kennung', options.reference]);
    return zeilen;
  }

  /** Eingangsbestaetigung an den Gast, sofort und mit Inhalt und Zeitpunkt. */
  async sendShopWithdrawalConfirmation(options: {
    to: string;
    organizationName: string;
    eventName: string;
    name: string;
    email: string;
    orderReference: string;
    message: string | null;
    receivedAt: Date;
    reference: string;
    replyTo: string | null;
  }): Promise<boolean> {
    const subject = `Eingangsbestätigung deines Widerrufs – ${options.organizationName}`;
    const intro = `Hallo ${options.name}, dein Widerruf der Bestellung ${options.orderReference} bei ${options.organizationName} ist eingegangen. Wir haben ihn an ${options.organizationName} weitergeleitet; dort wird er bearbeitet, auch die Erstattung.`;
    const html = rahmen({
      kontext: 'Widerruf',
      titel: subject,
      preheader: intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Dein Widerruf ist eingegangen'),
        absatz(intro),
        datenblock('Inhalt deines Widerrufs', this.widerrufZeilen(options)),
        fussnote(
          `Fragen zur Erstattung beantwortet ${options.organizationName}${options.replyTo ? ` (${options.replyTo})` : ''}. OpenEOS stellt nur die Software für den Shop bereit.`,
        ),
      ),
    });
    return this.sendEmail({
      to: options.to,
      subject,
      html,
      fromName: options.organizationName,
      replyTo: options.replyTo ?? undefined,
      redactRecipient: true,
    });
  }

  /** Der Widerruf an den Verein (Vertragspartner des Gastes). */
  async sendShopWithdrawalToClub(options: {
    to: string;
    organizationName: string;
    eventName: string;
    name: string;
    email: string;
    orderReference: string;
    message: string | null;
    receivedAt: Date;
    reference: string;
    orderFound: boolean;
  }): Promise<boolean> {
    const subject = `Widerruf einer Shop-Bestellung: ${options.orderReference}`;
    const intro = `Über die Widerrufsfunktion eures Shops (${options.eventName}) hat ${options.name} den Vertrag über die Bestellung ${options.orderReference} widerrufen. Der Gast hat eine Eingangsbestätigung mit diesem Inhalt bekommen.`;
    const html = rahmen({
      kontext: 'Widerruf',
      titel: `OpenEOS — ${subject}`,
      preheader: intro,
      empfaenger: options.to,
      appUrl: this.appUrl,
      inhalt: stapeln(
        ueberschrift('Widerruf eingegangen'),
        absatz(intro),
        datenblock('Widerruf', this.widerrufZeilen(options)),
        hinweis(
          options.orderFound
            ? 'Bestellung gefunden'
            : 'Bestellung nicht eindeutig zugeordnet',
          options.orderFound
            ? 'Bestellnummer und E-Mail-Adresse passen zu einer Bestellung in eurem Shop. Prüft den Widerruf und erstattet den Betrag innerhalb von 14 Tagen über die Bestellübersicht (Stornieren mit Erstattung).'
            : 'Zu Bestellnummer und E-Mail-Adresse haben wir keine Bestellung in eurem Shop gefunden. Prüft die Angaben und meldet euch beim Gast, bevor ihr erstattet.',
        ),
        fussnote(
          'Ihr habt in den rechtlichen Angaben eingestellt, dass für eure Bestellungen ein Widerrufsrecht besteht. Die Bearbeitung des Widerrufs liegt bei euch als Verkäufer.',
        ),
      ),
    });
    return this.sendEmail({
      to: options.to,
      subject,
      html,
      replyTo: options.email,
    });
  }

  async sendShopOrderConfirmationEmail(options: {
    to: string;
    name: string;
    organizationName: string;
    eventName: string;
    orderNumber: string;
    tableNumber?: string | null;
    itemsHtml: string;
    totalFormatted: string;
    /** Widerrufsfunktion (§ 356a BGB), nur wenn der Verein sie anbietet. */
    withdrawalUrl?: string | null;
  }): Promise<boolean> {
    const subject = `Bestellbestätigung ${options.orderNumber} – ${options.eventName}`;
    const html = this.getBaseTemplate(`
      <h1>Vielen Dank für deine Bestellung${options.name ? `, ${escapeHtml(options.name)}` : ''}!</h1>
      <p>
        Deine Zahlung ist eingegangen und die Bestellung
        <strong>${escapeHtml(options.orderNumber)}</strong> bei
        <strong>${escapeHtml(options.organizationName)}</strong> (${escapeHtml(options.eventName)}) wurde aufgenommen.
      </p>
      ${options.tableNumber ? `<p>Tisch: <strong>${escapeHtml(options.tableNumber)}</strong></p>` : ''}
      <div style="background: #f3f4f6; padding: 15px; border-radius: 8px; margin: 20px 0;">
        ${options.itemsHtml}
      </div>
      <p style="font-size: 16px;">
        <strong>Gesamtbetrag: ${escapeHtml(options.totalFormatted)}</strong><br>
        <span style="color: #666; font-size: 13px;">bezahlt per SumUp Online-Zahlung</span>
      </p>
      <p style="color: #666; font-size: 14px;">
        Diese E-Mail ist deine Bestellbestätigung und gilt als Zahlungsbeleg.
      </p>
      ${
        options.withdrawalUrl
          ? `<p style="color: #666; font-size: 14px;">Du möchtest deine Bestellung widerrufen? <a href="${escapeHtml(options.withdrawalUrl)}" style="color: #2563eb;">Vertrag widerrufen</a></p>`
          : ''
      }
    `);

    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendShiftConfirmationEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    shiftsSummary: string,
    /** Optionale Nachricht, die beim Bestaetigen eingegeben wurde. */
    note?: { message: string; senderName: string },
  ): Promise<boolean> {
    const subject = `Deine Schicht wurde bestätigt: ${shiftPlanName}`;
    /* Die Nachricht ist Freitext aus dem Dashboard und landet in HTML —
       also maskieren, Zeilenumbrueche bleiben erhalten. */
    const noteHtml = note?.message.trim()
      ? `<div style="background: #eff6ff; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #3b82f6;">
        <p style="margin: 0;">${escapeHtmlMitUmbruechen(note.message.trim())}</p>
        <p style="color: #666; font-size: 14px; margin: 10px 0 0 0;">Nachricht von: ${escapeHtml(note.senderName)}</p>
      </div>`
      : '';
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)}!</h1>
      <p>Gute Nachrichten! Deine Anmeldung zum <strong>${escapeHtml(shiftPlanName)}</strong> wurde bestätigt.</p>
      <p>Du bist für folgende Schichten eingeteilt:</p>
      <div style="background: #d1fae5; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #10b981;">
        ${shiftsSummary}
      </div>
      ${noteHtml}
      <p>Wir freuen uns auf dich!</p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  async sendShiftRejectionEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    reason?: string,
  ): Promise<boolean> {
    const subject = `Absage: ${shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)},</h1>
      <p>Leider müssen wir dir mitteilen, dass deine Anmeldung zum <strong>${escapeHtml(shiftPlanName)}</strong> nicht berücksichtigt werden konnte.</p>
      ${reason ? `<p><strong>Grund:</strong> ${escapeHtmlMitUmbruechen(reason)}</p>` : ''}
      <p>Bei Fragen kannst du dich gerne an die Organisatoren wenden.</p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  async sendShiftReminderEmail(options: {
    to: string;
    helperName: string;
    planName: string;
    jobName: string;
    shiftDate: string;
    shiftTime: string;
  }): Promise<boolean> {
    const subject = `Erinnerung: Deine Schicht bei ${options.planName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(options.helperName)}!</h1>
      <p>Dies ist eine freundliche Erinnerung an deine Schicht bei <strong>${escapeHtml(options.planName)}</strong>.</p>
      <div style="background: #fef3c7; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #f59e0b;">
        <p style="margin: 0;"><strong>${escapeHtml(options.jobName)}</strong></p>
        <p style="margin: 5px 0 0 0;">${escapeHtml(options.shiftDate)}</p>
        <p style="margin: 5px 0 0 0;">${escapeHtml(options.shiftTime)}</p>
      </div>
      <p>Wir freuen uns auf dich!</p>
    `);

    return this.sendEmail({ to: options.to, subject, html });
  }

  /** Multi-op proposal email: lists removed + added shifts with accept/decline
   *  buttons that link to the public response page. */
  /** Magic-link email that lets a helper open a token-based session and
   *  manage their own shifts in a plan without an account. */
  /** Sent on a schedule to helpers who haven't clicked their verification
   *  link yet — gentle nudge with the link re-attached. */
  async sendVerificationReminderEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    verifyUrl: string,
    attempt: number,
    maxAttempts: number,
  ): Promise<boolean> {
    const subject = `Erinnerung: Bestätige deine Schichten — ${shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)}!</h1>
      <p>Du hast dich für Schichten im Plan <strong>${escapeHtml(shiftPlanName)}</strong> angemeldet, aber deine E-Mail-Adresse noch nicht bestätigt.</p>
      <p>Damit deine Anmeldung gültig wird, klick bitte einmal auf den Bestätigungs-Link unten:</p>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${verifyUrl}" style="display: inline-block; padding: 12px 24px; background: #10b981; color: white; text-decoration: none; border-radius: 8px; font-weight: 600;">E-Mail bestätigen</a>
      </div>
      <p style="color: #666; font-size: 13px;">Erinnerung ${attempt} von ${maxAttempts}. Wenn du dich doch nicht eintragen möchtest, ignorier diese Mail einfach.</p>
    `);
    return this.sendEmail({ to: email, subject, html });
  }

  async sendHelperMagicLinkEmail(
    email: string,
    name: string,
    planName: string,
    manageUrl: string,
  ): Promise<boolean> {
    const subject = `Schichten verwalten: ${planName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo${name ? ` ${escapeHtml(name)}` : ''}!</h1>
      <p>Du hast einen Link zum Verwalten deiner Schichten im Plan <strong>${escapeHtml(planName)}</strong> angefordert.</p>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${manageUrl}" style="display: inline-block; padding: 12px 24px; background: #10b981; color: white; text-decoration: none; border-radius: 8px; font-weight: 600;">Meine Schichten öffnen</a>
      </div>
      <p style="color: #666; font-size: 13px;">Der Link ist 24 Stunden gültig. Falls du den Link nicht angefordert hast, kannst du diese Mail ignorieren.</p>
    `);
    return this.sendEmail({ to: email, subject, html });
  }

  async sendShiftChangeProposalEmail(options: {
    to: string;
    name: string;
    shiftPlanName: string;
    removedShifts: string[];
    addedShifts: string[];
    message?: string;
    acceptUrl: string;
    declineUrl: string;
  }): Promise<boolean> {
    const subject = `Schichtvorschlag: ${options.shiftPlanName}`;
    const removedBlock = options.removedShifts.length
      ? `<table style="width: 100%; border-collapse: collapse; margin: 12px 0;">
          <tr><td style="padding: 12px; background: #fee2e2; border-left: 4px solid #dc2626;">
            <div style="font-size: 12px; color: #991b1b; text-transform: uppercase; letter-spacing: .04em;">Wird entfernt</div>
            <ul style="margin: 6px 0 0; padding-left: 18px;">${options.removedShifts.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
          </td></tr>
        </table>`
      : '';
    const addedBlock = options.addedShifts.length
      ? `<table style="width: 100%; border-collapse: collapse; margin: 12px 0;">
          <tr><td style="padding: 12px; background: #d1fae5; border-left: 4px solid #10b981;">
            <div style="font-size: 12px; color: #065f46; text-transform: uppercase; letter-spacing: .04em;">Wird hinzugefügt</div>
            <ul style="margin: 6px 0 0; padding-left: 18px;">${options.addedShifts.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
          </td></tr>
        </table>`
      : '';
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(options.name)}!</h1>
      <p>Die Organisation möchte deine Schichten im Plan <strong>${escapeHtml(options.shiftPlanName)}</strong> ändern.</p>
      ${removedBlock}
      ${addedBlock}
      ${options.message ? `<p><strong>Nachricht:</strong></p><div style="background: #eff6ff; padding: 12px; border-radius: 6px; border-left: 4px solid #3b82f6; white-space: pre-wrap;">${escapeHtml(options.message)}</div>` : ''}
      <div style="margin: 24px 0; text-align: center;">
        <a href="${options.acceptUrl}" style="display: inline-block; padding: 12px 24px; background: #10b981; color: white; text-decoration: none; border-radius: 8px; font-weight: 600; margin-right: 8px;">✓ Annehmen</a>
        <a href="${options.declineUrl}" style="display: inline-block; padding: 12px 24px; background: #f3f4f6; color: #374151; text-decoration: none; border-radius: 8px; font-weight: 600;">✗ Ablehnen</a>
      </div>
      <p style="color: #666; font-size: 13px;">Klick einfach auf einen der Buttons. Bei Fragen melde dich bei den Organisatoren.</p>
    `);
    return this.sendEmail({ to: options.to, subject, html });
  }

  /** @deprecated Single-shift propose — kept only so old call sites don't
   *  break during refactor. New code should use sendShiftChangeProposalEmail. */
  async sendShiftMoveProposalEmail(options: {
    to: string;
    name: string;
    shiftPlanName: string;
    oldShiftLine: string;
    newShiftLine: string;
    message?: string;
    acceptUrl: string;
    declineUrl: string;
  }): Promise<boolean> {
    const subject = `Schichtvorschlag: ${options.shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(options.name)}!</h1>
      <p>Die Organisation möchte deine Schicht im Plan <strong>${escapeHtml(options.shiftPlanName)}</strong> verschieben.</p>
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr><td style="padding: 12px; background: #fee2e2; border-left: 4px solid #dc2626;">
          <div style="font-size: 12px; color: #991b1b; text-transform: uppercase; letter-spacing: .04em;">Bisher</div>
          <div style="margin-top: 4px;">${escapeHtml(options.oldShiftLine)}</div>
        </td></tr>
        <tr><td style="height: 8px;"></td></tr>
        <tr><td style="padding: 12px; background: #d1fae5; border-left: 4px solid #10b981;">
          <div style="font-size: 12px; color: #065f46; text-transform: uppercase; letter-spacing: .04em;">Vorgeschlagen</div>
          <div style="margin-top: 4px;">${escapeHtml(options.newShiftLine)}</div>
        </td></tr>
      </table>
      ${options.message ? `<p><strong>Nachricht:</strong></p><div style="background: #eff6ff; padding: 12px; border-radius: 6px; border-left: 4px solid #3b82f6; white-space: pre-wrap;">${escapeHtml(options.message)}</div>` : ''}
      <div style="margin: 24px 0; text-align: center;">
        <a href="${options.acceptUrl}" style="display: inline-block; padding: 12px 24px; background: #10b981; color: white; text-decoration: none; border-radius: 8px; font-weight: 600; margin-right: 8px;">✓ Annehmen</a>
        <a href="${options.declineUrl}" style="display: inline-block; padding: 12px 24px; background: #f3f4f6; color: #374151; text-decoration: none; border-radius: 8px; font-weight: 600;">✗ Ablehnen</a>
      </div>
      <p style="color: #666; font-size: 13px;">Klick einfach auf einen der Buttons. Bei Fragen melde dich bei den Organisatoren.</p>
    `);
    return this.sendEmail({ to: options.to, subject, html });
  }

  async sendShiftUpdatedEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    oldShiftLine: string,
    newShiftLine: string,
    note?: string,
  ): Promise<boolean> {
    const subject = `Schicht aktualisiert: ${shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)}!</h1>
      <p>Deine Einteilung im Schichtplan <strong>${escapeHtml(shiftPlanName)}</strong> wurde aktualisiert.</p>
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
        <tr>
          <td style="padding: 12px; background: #fee2e2; border-left: 4px solid #dc2626; border-radius: 6px 0 0 6px;">
            <div style="font-size: 12px; color: #991b1b; text-transform: uppercase; letter-spacing: .04em;">Vorher</div>
            <div style="margin-top: 4px;">${oldShiftLine}</div>
          </td>
        </tr>
        <tr><td style="height: 8px;"></td></tr>
        <tr>
          <td style="padding: 12px; background: #d1fae5; border-left: 4px solid #10b981; border-radius: 6px 0 0 6px;">
            <div style="font-size: 12px; color: #065f46; text-transform: uppercase; letter-spacing: .04em;">Jetzt</div>
            <div style="margin-top: 4px;">${newShiftLine}</div>
          </td>
        </tr>
      </table>
      ${note ? `<p><strong>Hinweis:</strong></p><div style="background: #eff6ff; padding: 12px; border-radius: 6px; border-left: 4px solid #3b82f6; white-space: pre-wrap;">${escapeHtml(note)}</div>` : ''}
      <p>Bei Fragen melde dich gerne bei den Organisatoren.</p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  async sendShiftMessageEmail(
    email: string,
    name: string,
    shiftPlanName: string,
    message: string,
    senderName: string,
  ): Promise<boolean> {
    const subject = `Nachricht zu: ${shiftPlanName}`;
    const html = this.getBaseTemplate(`
      <h1>Hallo ${escapeHtml(name)}!</h1>
      <p>Du hast eine Nachricht bezüglich <strong>${escapeHtml(shiftPlanName)}</strong> erhalten:</p>
      <div style="background: #eff6ff; padding: 15px; border-radius: 8px; margin: 20px 0; border-left: 4px solid #3b82f6;">
        <p style="white-space: pre-wrap;">${escapeHtml(message)}</p>
      </div>
      <p style="color: #666; font-size: 14px;">Gesendet von: ${escapeHtml(senderName)}</p>
    `);

    return this.sendEmail({ to: email, subject, html });
  }

  /** Free-form broadcast to a helper. Unlike sendShiftMessageEmail this does
   *  NOT prepend a "Hallo {name}" greeting or boilerplate — the admin controls
   *  the whole body via placeholders ({{name}}, {{plan}}, {{schichten}}), so we
   *  render it verbatim (HTML-escaped, newlines preserved). */
  async sendShiftBroadcastEmail(opts: {
    email: string;
    subject: string;
    body: string;
    senderName: string;
  }): Promise<boolean> {
    const html = this.getBaseTemplate(`
      <div style="white-space: pre-wrap; font-size: 15px; color: #333;">${escapeHtml(opts.body)}</div>
      <p style="color: #a1a1aa; font-size: 13px; margin-top: 28px;">Gesendet von ${escapeHtml(opts.senderName)}</p>
    `);
    return this.sendEmail({ to: opts.email, subject: opts.subject, html });
  }

  /**
   * Übergangsweg für Mails, die noch altes Markup mitbringen.
   *
   * Die Vorlagen sind auf Bausteine umgestellt (siehe email-template.ts).
   * Siebzehn Mails — überwiegend rund um Schichtpläne — reichen ihren
   * Inhalt noch als HTML-Schnipsel herein. Statt sie aussehen zu lassen
   * wie vorher, während der Rest neu aussieht, übersetzt diese Funktion
   * die immer gleichen alten Muster auf die neue Typografie und setzt
   * sie in den neuen Rahmen.
   *
   * Das ist ausdrücklich eine Brücke, keine Lösung: Wer eine dieser
   * Mails anfasst, stellt sie bitte auf `rahmen()` und die Bausteine um
   * und nimmt sie damit aus diesem Weg heraus.
   *
   * Anders als die Bausteine maskiert dieser Weg nichts selbst: `content`
   * ist fertiges HTML. Jeder Wert, der von Nutzern stammt (Namen,
   * Plannamen, Nachrichten, Gruende), geht deshalb durch `escapeHtml`,
   * bevor er hier landet. Fertige HTML-Schnipsel als Parameter
   * (`shiftsSummary`, `itemsHtml`, die Schichtzeilen von
   * sendShiftUpdatedEmail) maskieren ihre Werte schon beim Erzeugen.
   */
  private getBaseTemplate(
    content: string,
    kontext = 'Benachrichtigung',
  ): string {
    const angepasst = content
      // Überschrift
      .replace(
        /<h1[^>]*>([\s\S]*?)<\/h1>/g,
        '<h1 style="margin:0 0 12px;font-family:Arial, Helvetica, sans-serif;font-size:30px;line-height:1.1;font-weight:bold;letter-spacing:-0.9px;color:#14180f">$1</h1>',
      )
      // Der blaue Knopf aus der alten Vorlage
      .replace(
        /background:\s*#2563eb;\s*color:\s*white;\s*padding:[^;]+;\s*border-radius:[^;]+;\s*text-decoration:\s*none;\s*font-weight:\s*600;?/g,
        'background:#14180f;color:#f5f2ea;padding:11px 18px;border-radius:6px;text-decoration:none;font-weight:bold;font-family:Arial, Helvetica, sans-serif;font-size:14px;display:inline-block',
      )
      // Links in der alten Akzentfarbe
      .replace(/color:\s*#2563eb/g, 'color:#1e5433')
      // Kleingedrucktes
      .replace(
        /<p style="color:\s*#666;\s*font-size:\s*14px;">/g,
        '<p style="margin:0 0 12px;font-family:Arial, Helvetica, sans-serif;font-size:13px;line-height:1.6;color:#6b7068">',
      )
      // Fließtext ohne eigene Stile
      .replace(
        /<p>/g,
        '<p style="margin:0 0 14px;font-family:Arial, Helvetica, sans-serif;font-size:16px;line-height:1.55;color:#6b7068">',
      )
      // Label-Spalten der alten Datentabellen
      .replace(
        /<td style="padding:\s*6px 0;\s*color:\s*#666;">/g,
        '<td width="150" style="width:150px;padding:9px 12px 9px 0;font-family:\'Courier New\', Courier, monospace;font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#6b7068;border-bottom:1px solid #e3ded1">',
      )
      .replace(
        /<td style="padding:\s*6px 0;">/g,
        '<td style="padding:9px 0;font-family:Arial, Helvetica, sans-serif;font-size:15px;font-weight:bold;color:#14180f;border-bottom:1px solid #e3ded1">',
      );

    return rahmen({
      kontext,
      preheader: '',
      appUrl: this.appUrl,
      inhalt: angepasst,
    });
  }
}

/** Ein Rechtstext mit Links auf eine bestimmte Fassung (fuer Mails). */
export interface LegalEmailDocument {
  label: string;
  version: string;
  versionUrl: string;
  pdfUrl: string;
}

/** Angaben fuer die Mitteilung nach § 146a Abs. 4 AO in der Buchungsmail. */
export interface BookingElsterData {
  softwareName: string;
  manufacturer: string;
  softwareVersion: string;
  registerSerial: string;
  tse: {
    serialNumber: string | null;
    certificationId: string | null;
    certificateExpiresAt: Date | null;
    activatedAt: Date | null;
  } | null;
}

/** 2026-11-04 → 4. November 2026 */
function fassungsdatum(version: string): string {
  const [y, m, d] = version.split('-').map(Number);
  if (!y || !m || !d) return version;
  return new Intl.DateTimeFormat('de-DE', {
    dateStyle: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** Liste „AGB (Fassung vom …): Ansehen · PDF“. */
function dokumentLinks(documents: LegalEmailDocument[]): string {
  return documents
    .map((doc) =>
      absatz(
        `<strong>${escapeHtml(doc.label)}</strong> (Fassung vom ${escapeHtml(fassungsdatum(doc.version))}): <a href="${escapeHtml(doc.versionUrl)}">ansehen</a> · <a href="${escapeHtml(doc.pdfUrl)}">PDF</a>`,
        true,
      ),
    )
    .join('');
}
