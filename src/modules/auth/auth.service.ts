import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, IsNull } from 'typeorm';
import { CACHE_MANAGER, Cache } from '@nestjs/cache-manager';
import { gesperrterTokenSchluessel } from './token-blocklist';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import {
  User,
  Organization,
  UserOrganization,
  RefreshToken,
  Invitation,
  LoginMagicLink,
} from '../../database/entities';
import { OrganizationRole } from '../../database/entities/user-organization.entity';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import { EmailService } from '../email/email.service';
import { recordInitialCountry } from '../organizations/country/country.writes';
import { initialOperatingMode } from '../../common/utils/operating-mode.util';
import { defaultCurrency } from '../../common/currency';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { TwoFactorService } from './two-factor.service';
import {
  ACCESS_TOKEN_TYPE,
  TWO_FACTOR_PENDING_TOKEN_TYPE,
} from './token-types';
import {
  RegisterDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  ChangePasswordDto,
} from './dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { DeploymentService } from '../../common/services/deployment.service';
import {
  LEGAL_DOCUMENTS,
  LegalAcceptance,
} from '../../database/entities/legal-acceptance.entity';
import {
  acceptanceRows,
  AcceptanceClient,
  LegalService,
} from '../legal/legal.service';
import { assertCurrentPassword } from './current-password';
import {
  TARGET_LIMITS,
  TargetLimitService,
} from '../../common/rate-limit/target-limit.service';
import { LoginBackoffService } from './login-backoff.service';

/** Woher eine Anmeldung kam — fuer die Sitzungsliste. */
export interface SessionClient {
  userAgent?: string;
  ip?: string;
}

/* Die Spalten der refresh_tokens-Tabelle: device_info varchar(255),
   ip_address varchar(45). Laengere Werte wuerden das Speichern scheitern
   lassen, also abschneiden — die Oberflaeche wertet den Rohwert aus. */
function sessionColumns(client?: SessionClient): {
  deviceInfo: string | null;
  ipAddress: string | null;
} {
  return {
    deviceInfo: client?.userAgent ? client.userAgent.slice(0, 255) : null,
    ipAddress: client?.ip ? client.ip.slice(0, 45) : null,
  };
}

/* Sperre des ganzen Kontos fuer Passwort-Anmeldungen: erst nach vielen
   Fehlversuchen von verschiedenen Adressen. Gegen Raten von einer Adresse
   aus bremst LoginBackoffService schon viel frueher. */
export const ACCOUNT_LOCK_THRESHOLD = 20;
const LOCK_DURATION_MINUTES = 15;

const BCRYPT_ROUNDS = 12;
const REFRESH_TOKEN_EXPIRY_DAYS = 7;
const PASSWORD_RESET_EXPIRY_HOURS = 1;
const EMAIL_VERIFICATION_EXPIRY_HOURS = 24;
/* Kurz gehalten: ein Postfach steht laenger offen als ein Browserfenster,
   und der Link ersetzt hier ein Passwort. */
const MAGIC_LINK_EXPIRY_MINUTES = 15;
/* Nur die Spanne zwischen Passwort und Code — wer laenger braucht, meldet
   sich neu an. */
const TWO_FACTOR_PENDING_EXPIRY_MINUTES = 10;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Organization)
    private readonly organizationRepository: Repository<Organization>,
    @InjectRepository(UserOrganization)
    private readonly userOrganizationRepository: Repository<UserOrganization>,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepository: Repository<RefreshToken>,
    @InjectRepository(Invitation)
    private readonly invitationRepository: Repository<Invitation>,
    @InjectRepository(LoginMagicLink)
    private readonly loginMagicLinkRepository: Repository<LoginMagicLink>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly dataSource: DataSource,
    private readonly emailService: EmailService,
    private readonly platformSettingsService: PlatformSettingsService,
    private readonly twoFactorService: TwoFactorService,
    @Inject(CACHE_MANAGER)
    private readonly cacheManager: Cache,
    private readonly deployment: DeploymentService,
    /* Optional, damit Tests ohne Rechtstexte-Modul auskommen. */
    @Optional()
    private readonly legalService?: LegalService,
    /* Grenzen je Empfaenger fuer Mails (TargetLimitService). */
    @Optional()
    private readonly targetLimits?: TargetLimitService,
    /* Bremse je Konto und Adresse fuer Passwort-Anmeldungen. */
    @Optional()
    private readonly loginBackoff?: LoginBackoffService,
  ) {}

  /** Liegt ein Mailvorgang fuer diese Adresse noch in der Grenze? */
  private async mailAllowed(
    scope: keyof typeof TARGET_LIMITS,
    email: string,
  ): Promise<boolean> {
    if (!this.targetLimits) return true;
    return this.targetLimits.allow(
      `auth:${scope}`,
      email,
      TARGET_LIMITS[scope],
    );
  }

  async getPendingInvitations(userId: string): Promise<Invitation[]> {
    const user = await this.userRepository.findOneOrFail({
      where: { id: userId },
    });

    return this.invitationRepository.find({
      where: {
        email: user.email.toLowerCase(),
        acceptedAt: IsNull(),
      },
      relations: ['organization'],
      order: { createdAt: 'DESC' },
    });
  }

  async register(
    registerDto: RegisterDto,
    client?: AcceptanceClient,
  ): Promise<{
    user: User;
    requiresEmailVerification: true;
    /** Ohne Passwort ging statt der Bestaetigung ein Anmeldelink raus. */
    magicLinkSent: boolean;
  }> {
    const {
      email,
      password,
      firstName,
      lastName,
      organizationName,
      country,
      newsletterOptIn,
      acceptTerms,
      confirmBusiness,
    } = registerDto;

    /* Die DTO-Pruefung verlangt beide Haken schon; hier noch einmal, falls
       register() einmal von woanders aufgerufen wird. */
    if (acceptTerms !== true || confirmBusiness !== true) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_ERROR,
        reason: ErrorReasons.LEGAL_ACCEPTANCE_REQUIRED,
        message:
          'Bitte akzeptiere die AGB und den Auftragsverarbeitungsvertrag und bestätige den Kundenkreis.',
      });
    }

    /* Eigenstaendig gibt es keine Selbstregistrierung.
       Zwei Gruende: sie legt jedes Mal eine weitere Organisation an, und sie
       setzt einen funktionierenden Mailversand voraus — ohne den bliebe das
       neue Konto unbestaetigt und damit dauerhaft ausgesperrt. Benutzer legt
       dort die Administration an (POST /users), mit sofort gueltigem Konto. */
    if (this.deployment.isSelfHosted) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.SELF_REGISTRATION_DISABLED,
        message:
          'Selbstregistrierung ist in dieser Installation nicht möglich. ' +
          'Bitte wende dich an die Administration.',
      });
    }

    // Check if user already exists
    const existingUser = await this.userRepository.findOne({
      where: { email: email.toLowerCase() },
    });

    if (existingUser) {
      throw new ConflictException({
        code: ErrorCodes.USER_EXISTS,
        message: 'Ein Benutzer mit dieser E-Mail-Adresse existiert bereits',
      });
    }

    /* Ohne Passwort bleibt die Spalte leer — das Konto laeuft dann ueber
       Anmeldelinks. */
    const passwordHash = password
      ? await bcrypt.hash(password, BCRYPT_ROUNDS)
      : null;

    // Generate the email verification token up front so it's created
    // atomically with the user in the same transaction
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationTokenHash = crypto
      .createHash('sha256')
      .update(verificationToken)
      .digest('hex');

    // Use transaction for user and organization creation
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let registeredOrganization: Organization | null = null;

    try {
      // Create user
      const user = this.userRepository.create({
        email: email.toLowerCase(),
        passwordHash,
        firstName,
        lastName,
        isActive: true,
        emailVerificationToken: verificationTokenHash,
        emailVerificationExpiresAt: new Date(
          Date.now() + EMAIL_VERIFICATION_EXPIRY_HOURS * 60 * 60 * 1000,
        ),
        // Zeitpunkt der Einwilligung als Nachweis; ohne Haken keine.
        newsletterOptInAt: newsletterOptIn === true ? new Date() : null,
      });
      await queryRunner.manager.save(user);

      // Create organization if name provided
      if (organizationName) {
        const slug = await this.generateOrganizationSlug(organizationName);
        const supportPin = this.generateSupportPin();

        const organization = this.organizationRepository.create({
          name: organizationName,
          slug,
          supportPin,
          settings: {
            currency: defaultCurrency(country),
          } as Organization['settings'],
          // Neue Organisation: Betriebsart nach Land (DE: bargeldlos).
          country,
          ...initialOperatingMode(country, this.deployment.isSelfHosted),
        });
        await queryRunner.manager.save(organization);
        await recordInitialCountry(
          queryRunner.manager,
          organization.id,
          country,
          user,
        );

        // Create user-organization relationship as admin
        const userOrganization = this.userOrganizationRepository.create({
          user,
          organization,
          role: OrganizationRole.ADMIN,
        });
        await queryRunner.manager.save(userOrganization);
        registeredOrganization = organization;
      }

      /* Nachweis der Annahme von AGB und AVV (Fassung, Zeitpunkt, IP,
         Browser) — in derselben Transaktion: ohne Nachweis kein Konto. */
      const legalConfig = this.legalService?.config;
      if (legalConfig?.enabled) {
        await queryRunner.manager.insert(
          LegalAcceptance,
          acceptanceRows({
            config: legalConfig,
            user,
            organization: registeredOrganization
              ? {
                  id: registeredOrganization.id,
                  name: registeredOrganization.name,
                }
              : null,
            documents: LEGAL_DOCUMENTS,
            context: 'registration',
            businessConfirmed: true,
            client,
          }),
        );
      }

      await queryRunner.commitTransaction();

      this.logger.log(`User registered: ${user.email}`);

      /* Mails ausserhalb der Transaktion, damit ein langsamer oder
         ausgefallener Mailserver nie eine gelungene Registrierung
         zuruecknimmt. */

      /* Ohne Passwort waeren es sonst zwei Mails hintereinander, die
         dasselbe verlangen: Adresse bestaetigen und dann anmelden. Der
         Anmeldelink erledigt beides — das Einloesen setzt die Bestaetigung
         mit. */
      if (passwordHash) {
        const appUrl =
          this.configService.get<string>('APP_URL') || 'http://localhost:3000';
        const verifyUrl = `${appUrl}/verify-email?token=${verificationToken}`;
        await this.emailService.sendEmailVerificationEmail({
          to: user.email,
          firstName: user.firstName,
          verifyUrl,
        });
      } else {
        await this.requestLoginMagicLink(user.email);
      }

      await this.notifyAdminOfRegistration(user);

      // Welche Fassungen angenommen wurden, mit Links und PDFs.
      await this.legalService?.sendRegistrationEmail({
        user,
        organizationName: registeredOrganization?.name ?? null,
        acceptedAt: new Date(),
      });

      return {
        user,
        requiresEmailVerification: true,
        magicLinkSent: !passwordHash,
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Sends the "new registration" notice to the configured admin notification
   * address (super-admin settings, falling back to ADMIN_NOTIFY_EMAIL /
   * ADMIN_EMAIL). Silently does nothing if the toggle is off or no address
   * is configured anywhere.
   */
  private async notifyAdminOfRegistration(user: User): Promise<void> {
    const notifyEmail =
      await this.platformSettingsService.resolveNotificationTarget(
        'userRegistered',
      );
    if (!notifyEmail) {
      return;
    }

    await this.emailService.sendAdminRegistrationNotification({
      to: notifyEmail,
      name: `${user.firstName} ${user.lastName}`.trim(),
      email: user.email,
      registeredAt: new Date(),
    });
  }

  /**
   * (Re)generates an email verification token for a user and sends the mail.
   */
  private async issueVerificationEmail(user: User): Promise<void> {
    const verificationToken = crypto.randomBytes(32).toString('hex');
    user.emailVerificationToken = crypto
      .createHash('sha256')
      .update(verificationToken)
      .digest('hex');
    user.emailVerificationExpiresAt = new Date(
      Date.now() + EMAIL_VERIFICATION_EXPIRY_HOURS * 60 * 60 * 1000,
    );
    await this.userRepository.save(user);

    const appUrl =
      this.configService.get<string>('APP_URL') || 'http://localhost:3000';
    const verifyUrl = `${appUrl}/verify-email?token=${verificationToken}`;
    await this.emailService.sendEmailVerificationEmail({
      to: user.email,
      firstName: user.firstName,
      verifyUrl,
    });
  }

  async verifyEmail(token: string): Promise<void> {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const user = await this.userRepository.findOne({
      where: { emailVerificationToken: tokenHash },
    });

    if (!user) {
      throw new BadRequestException({
        code: ErrorCodes.INVALID_TOKEN,
        reason: ErrorReasons.VERIFICATION_LINK_INVALID,
        message: 'Ungültiger oder abgelaufener Bestätigungslink',
      });
    }

    if (
      !user.emailVerificationExpiresAt ||
      user.emailVerificationExpiresAt < new Date()
    ) {
      throw new BadRequestException({
        code: ErrorCodes.TOKEN_EXPIRED,
        reason: ErrorReasons.VERIFICATION_LINK_EXPIRED,
        message: 'Bestätigungslink ist abgelaufen',
      });
    }

    user.emailVerifiedAt = new Date();
    user.emailVerificationToken = null;
    user.emailVerificationExpiresAt = null;
    await this.userRepository.save(user);

    this.logger.log(`Email verified for user: ${user.email}`);
  }

  async resendVerificationEmail(email: string): Promise<void> {
    const user = await this.userRepository.findOne({
      where: { email: email.toLowerCase() },
    });

    // Always behave the same way regardless of whether the account exists
    // or is already verified, to prevent user enumeration.
    if (!user || user.emailVerifiedAt) {
      this.logger.log(`Verification resend requested for ${email} (no-op)`);
      return;
    }
    // Still wie oben: die Antwort verraet nicht, ob eine Mail rausging.
    if (!(await this.mailAllowed('verificationResend', user.email))) return;

    await this.issueVerificationEmail(user);

    this.logger.log(`Verification email resent to: ${user.email}`);
  }

  /**
   * Passwort-Anmeldung pruefen. Sperren (je Adresse und fuer das ganze
   * Konto) betreffen nur diesen Weg: laufende Sitzungen bleiben, und der
   * Anmeldelink per E-Mail funktioniert weiter.
   */
  async validateUser(
    email: string,
    password: string,
    ip?: string | null,
  ): Promise<User | null> {
    const user = await this.userRepository.findOne({
      where: { email: email.toLowerCase() },
      relations: ['userOrganizations', 'userOrganizations.organization'],
    });

    if (!user) {
      return null;
    }

    const waitMs = Math.max(
      user.lockedUntil ? user.lockedUntil.getTime() - Date.now() : 0,
      (await this.loginBackoff?.remainingMs(user.id, ip)) ?? 0,
    );
    if (waitMs > 0) {
      const remainingMinutes = Math.ceil(waitMs / 60000);
      throw new UnauthorizedException({
        code: ErrorCodes.ACCOUNT_LOCKED,
        message: `Zu viele Fehlversuche: Die Anmeldung mit Passwort ist für ${remainingMinutes} Minuten gesperrt. Mit dem Anmeldelink per E-Mail kommst du weiterhin rein.`,
        params: { minutes: remainingMinutes },
      });
    }

    // Check if account is active
    if (!user.isActive) {
      throw new UnauthorizedException({
        code: ErrorCodes.ACCOUNT_INACTIVE,
        message: 'Konto ist deaktiviert',
      });
    }

    /* Konten aus der Registrierung ohne Passwort haben keinen Hash. Hier
       eine allgemeine "Anmeldedaten falsch"-Meldung auszugeben, hiesse,
       Leute nach einem Passwort suchen zu lassen, das es nie gab. Dass
       das Konto existiert, verraet die Registrierung ohnehin. */
    if (!user.passwordHash) {
      throw new UnauthorizedException({
        code: ErrorCodes.PASSWORD_LOGIN_UNAVAILABLE,
        message:
          'Für dieses Konto ist kein Passwort gesetzt. Melde dich per Anmeldelink an.',
      });
    }

    // Validate password
    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);

    if (!isPasswordValid) {
      await this.handleFailedLogin(user, ip);
      return null;
    }

    // Password is valid — only now do we check email verification, so we
    // never leak whether a password was correct via the error branch above.
    if (!user.emailVerifiedAt) {
      throw new ForbiddenException({
        code: ErrorCodes.EMAIL_NOT_VERIFIED,
        message: 'Bitte bestätige zuerst deine E-Mail-Adresse',
      });
    }

    // Reset failed login attempts on successful login
    await this.loginBackoff?.clear(user.id, ip);
    if (user.failedLoginAttempts > 0) {
      user.failedLoginAttempts = 0;
      user.lockedUntil = null;
      await this.userRepository.save(user);
    }

    // Update last login
    user.lastLoginAt = new Date();
    await this.userRepository.save(user);

    return user;
  }

  private async handleFailedLogin(
    user: User,
    ip?: string | null,
  ): Promise<void> {
    const backoffMs =
      (await this.loginBackoff?.recordFailure(user.id, ip)) ?? 0;

    user.failedLoginAttempts += 1;
    let accountLocked = false;
    if (user.failedLoginAttempts >= ACCOUNT_LOCK_THRESHOLD) {
      user.lockedUntil = new Date(
        Date.now() + LOCK_DURATION_MINUTES * 60 * 1000,
      );
      // Neue Runde nach Ablauf der Sperre, nicht sofort wieder gesperrt.
      user.failedLoginAttempts = 0;
      accountLocked = true;
      this.logger.warn(`Password login locked for user ${user.id}`);
    }

    await this.userRepository.save(user);

    if (accountLocked || backoffMs > 0) {
      const minutes = accountLocked
        ? LOCK_DURATION_MINUTES
        : Math.ceil(backoffMs / 60000);
      await this.notifyLoginLocked(user, minutes);
    }
  }

  /**
   * Hinweis an das Konto, dass die Passwort-Anmeldung wegen Fehlversuchen
   * pausiert. Hoechstens alle sechs Stunden eine Mail, Fehler beim Senden
   * halten die Anmeldung nicht auf.
   */
  private async notifyLoginLocked(user: User, minutes: number): Promise<void> {
    try {
      if (!(await this.mailAllowed('loginLockNotice', user.email))) return;
      const appUrl =
        this.configService.get<string>('APP_URL') || 'http://localhost:3000';
      await this.emailService.sendLoginLockedEmail({
        to: user.email,
        firstName: user.firstName,
        minutes,
        loginUrl: `${appUrl}/login`,
        resetUrl: `${appUrl}/forgot-password`,
      });
    } catch (error) {
      this.logger.warn(
        `Login lock notice failed for user ${user.id}: ${(error as Error).message}`,
      );
    }
  }

  async login(
    user: User,
    client?: SessionClient,
  ): Promise<{
    user: User;
    accessToken: string;
    refreshToken: string;
  }> {
    const tokens = await this.generateTokens(user, client);

    this.logger.log(`User logged in: ${user.email}`);

    return {
      user,
      ...tokens,
    };
  }

  async refreshTokens(
    refreshTokenValue: string,
    client?: SessionClient,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
  }> {
    // Hash the token to find it in the database
    const tokenHash = this.hashToken(refreshTokenValue);

    // Find the refresh token
    const storedToken = await this.refreshTokenRepository.findOne({
      where: { tokenHash },
      relations: ['user'],
    });

    if (!storedToken) {
      throw new UnauthorizedException({
        code: ErrorCodes.INVALID_TOKEN,
        reason: ErrorReasons.REFRESH_TOKEN_INVALID,
        message: 'Ungültiger Refresh-Token',
      });
    }

    // Check if token is expired
    if (storedToken.expiresAt < new Date()) {
      await this.refreshTokenRepository.remove(storedToken);
      throw new UnauthorizedException({
        code: ErrorCodes.TOKEN_EXPIRED,
        reason: ErrorReasons.REFRESH_TOKEN_EXPIRED,
        message: 'Refresh-Token ist abgelaufen',
      });
    }

    // Check if token is revoked
    if (storedToken.revokedAt) {
      throw new UnauthorizedException({
        code: ErrorCodes.TOKEN_REVOKED,
        reason: ErrorReasons.REFRESH_TOKEN_REVOKED,
        message: 'Refresh-Token wurde widerrufen',
      });
    }

    // Check if user is still active
    if (!storedToken.user.isActive) {
      throw new UnauthorizedException({
        code: ErrorCodes.ACCOUNT_INACTIVE,
        message: 'Konto ist deaktiviert',
      });
    }

    /* Rotation in derselben Zeile statt alte sperren und neue anlegen.
       Sonst wuchs die Sitzungsliste mit jedem Erneuern um einen Eintrag,
       und die Sitzung verlor ihre Kennung, an der die Oberflaeche "dieses
       Geraet" erkennt. Der alte Token taugt danach trotzdem nichts mehr:
       sein Hash steht nirgends mehr, er wird oben als ungueltig
       abgewiesen.

       Die Bedingung auf den alten Hash macht das Ersetzen atomar. Kommen
       zwei Erneuerungen mit demselben Token gleichzeitig an, gewinnt eine;
       die andere findet ihren Hash nicht mehr und scheitert, statt eine
       zweite gueltige Kette zu eroeffnen. */
    const refreshTokenValueNew = crypto.randomBytes(32).toString('hex');
    const { ipAddress, deviceInfo } = sessionColumns(client);
    const rotated = await this.refreshTokenRepository.update(
      { id: storedToken.id, tokenHash, revokedAt: IsNull() },
      {
        tokenHash: this.hashToken(refreshTokenValueNew),
        expiresAt: this.refreshTokenExpiry(),
        // Die letzte bekannte Adresse; das Geraet nur nachtragen, wenn es
        // fehlt (Sitzungen von vor dieser Aenderung).
        ...(ipAddress ? { ipAddress } : {}),
        ...(!storedToken.deviceInfo && deviceInfo ? { deviceInfo } : {}),
      },
    );
    if (!rotated.affected) {
      throw new UnauthorizedException({
        code: ErrorCodes.INVALID_TOKEN,
        reason: ErrorReasons.REFRESH_TOKEN_INVALID,
        message: 'Ungültiger Refresh-Token',
      });
    }

    this.logger.log(`Tokens refreshed for user: ${storedToken.user.email}`);

    return {
      accessToken: this.signAccessToken(storedToken.user, storedToken.id),
      refreshToken: refreshTokenValueNew,
    };
  }

  async logout(
    userId: string,
    refreshToken?: string,
    accessToken?: string,
  ): Promise<void> {
    if (refreshToken) {
      // Hash the token to find it
      const tokenHash = this.hashToken(refreshToken);

      // Revoke specific refresh token
      await this.refreshTokenRepository.update(
        { tokenHash, userId },
        { revokedAt: new Date() },
      );
    } else {
      // Revoke all refresh tokens for user
      await this.refreshTokenRepository
        .createQueryBuilder()
        .update()
        .set({ revokedAt: new Date() })
        .where('userId = :userId AND revokedAt IS NULL', { userId })
        .execute();
    }

    /* Den vorgelegten Zugangstoken sperren — und nur diesen.
       Vorher wurde unter `blacklist:<userId>` vermerkt, dass der Benutzer
       sich abgemeldet hat. Das war doppelt falsch: gelesen wurde der
       Eintrag nirgends, ein Token blieb nach dem Abmelden also bis zu
       einer Stunde gueltig. Und haette man ihn gelesen, haette das
       Abmelden an der Kasse zugleich jedes andere Geraet desselben
       Kontos hinausgeworfen.

       Der Eintrag laeuft ab, wenn der Token ohnehin abgelaufen waere —
       danach lehnt ihn die Signaturpruefung von selbst ab. */
    if (accessToken) {
      const verbleibend = this.verbleibendeGueltigkeitMs(accessToken);
      if (verbleibend > 0) {
        await this.cacheManager.set(
          gesperrterTokenSchluessel(accessToken),
          true,
          verbleibend,
        );
      }
    }

    this.logger.log(`User logged out: ${userId}`);
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto): Promise<void> {
    const { email } = forgotPasswordDto;

    const user = await this.userRepository.findOne({
      where: { email: email.toLowerCase() },
    });

    // Always return success to prevent email enumeration
    if (!user) {
      this.logger.log(
        `Password reset requested for non-existent email: ${email}`,
      );
      return;
    }

    // Still wie oben: die Antwort verraet nicht, ob eine Mail rausging.
    if (!(await this.mailAllowed('passwordReset', user.email))) return;

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto
      .createHash('sha256')
      .update(resetToken)
      .digest('hex');

    // Store reset token
    user.passwordResetToken = resetTokenHash;
    user.passwordResetExpiresAt = new Date(
      Date.now() + PASSWORD_RESET_EXPIRY_HOURS * 60 * 60 * 1000,
    );
    await this.userRepository.save(user);

    const appUrl =
      this.configService.get<string>('APP_URL') || 'http://localhost:3000';
    const resetUrl = `${appUrl}/reset-password?token=${resetToken}`;

    try {
      await this.emailService.sendPasswordResetEmail({
        to: user.email,
        firstName: user.firstName,
        resetUrl,
      });
      this.logger.log(`Password reset email sent to ${email}`);
    } catch (error) {
      this.logger.error(
        `Failed to send password reset email to ${email}`,
        error,
      );
    }
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto): Promise<void> {
    const { token, password } = resetPasswordDto;

    // Hash the provided token to compare with stored hash
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const user = await this.userRepository.findOne({
      where: { passwordResetToken: tokenHash },
    });

    if (!user) {
      throw new BadRequestException({
        code: ErrorCodes.INVALID_TOKEN,
        reason: ErrorReasons.RESET_TOKEN_INVALID,
        message: 'Ungültiger oder abgelaufener Reset-Token',
      });
    }

    if (
      !user.passwordResetExpiresAt ||
      user.passwordResetExpiresAt < new Date()
    ) {
      throw new BadRequestException({
        code: ErrorCodes.TOKEN_EXPIRED,
        reason: ErrorReasons.RESET_TOKEN_EXPIRED,
        message: 'Reset-Token ist abgelaufen',
      });
    }

    // Update password
    user.passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    user.passwordResetToken = null;
    user.passwordResetExpiresAt = null;
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    await this.userRepository.save(user);

    // Revoke all refresh tokens
    await this.refreshTokenRepository
      .createQueryBuilder()
      .update()
      .set({ revokedAt: new Date() })
      .where('userId = :userId AND revokedAt IS NULL', { userId: user.id })
      .execute();
    // Vertraute Geraete gelten nach einem neuen Passwort nicht mehr.
    await this.twoFactorService.revokeTrustedDevices(user.id);

    this.logger.log(`Password reset for user: ${user.email}`);
  }

  /**
   * Neues Passwort fuer den angemeldeten Benutzer. Danach gelten nur noch
   * die aktuelle Sitzung und neue Anmeldungen: alle anderen Sitzungen
   * (Refresh-Tokens) werden beendet. Ohne bekannte Sitzung — Token von vor
   * der Sitzungskennung — enden alle.
   */
  async changePassword(
    userId: string,
    changePasswordDto: ChangePasswordDto,
    currentSessionId?: string | null,
  ): Promise<void> {
    const { currentPassword, newPassword } = changePasswordDto;

    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      throw new UnauthorizedException({
        code: ErrorCodes.UNAUTHORIZED,
        reason: ErrorReasons.USER_NOT_FOUND,
        message: 'Benutzer nicht gefunden',
      });
    }

    /* Wer noch keines hat, setzt hier sein erstes — es gibt kein altes zu
       pruefen. Die angemeldete Sitzung ist der Nachweis, und in die kommt
       nur, wer einen Anmeldelink aus dem eigenen Postfach geholt hat. */
    await assertCurrentPassword(user.passwordHash, currentPassword);

    // Update password
    user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.userRepository.save(user);
    await this.twoFactorService.revokeTrustedDevices(user.id);

    const others = this.refreshTokenRepository
      .createQueryBuilder()
      .update()
      .set({ revokedAt: new Date() })
      .where('userId = :userId AND revokedAt IS NULL', { userId: user.id });
    if (currentSessionId) {
      others.andWhere('id != :currentSessionId', { currentSessionId });
    }
    await others.execute();

    this.logger.log(`Password changed for user: ${user.email}`);
  }

  async getCurrentUser(userId: string): Promise<User> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      relations: ['userOrganizations', 'userOrganizations.organization'],
    });

    if (!user) {
      throw new UnauthorizedException({
        code: ErrorCodes.UNAUTHORIZED,
        reason: ErrorReasons.USER_NOT_FOUND,
        message: 'Benutzer nicht gefunden',
      });
    }

    return user;
  }

  /**
   * Anmeldelink anfordern.
   *
   * Gibt nie preis, ob es die Adresse gibt — jeder Aufruf endet gleich.
   * Wer hier eine Fehlermeldung bekaeme, koennte die Benutzerliste
   * abfragen.
   */
  async requestLoginMagicLink(
    email: string,
    requestedIp?: string,
  ): Promise<void> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) return;

    const user = await this.userRepository.findOne({
      where: { email: cleanEmail },
    });

    /* Deaktivierte Konten bekommen keinen Link. Still, aus demselben
       Grund wie oben. Eine Sperre nach falschen Passwoertern gilt nur fuer
       die Passwort-Anmeldung — der Link kommt trotzdem, er ist der Weg
       hinein, waehrend jemand anderes am Passwort raet. */
    if (!user || !user.isActive) return;

    if (!(await this.mailAllowed('loginMagicLink', user.email))) return;

    /* Aeltere offene Links dieses Kontos entwerten. Sonst sammeln sich mit
       jedem Klick auf "nochmal senden" weitere gueltige Schluessel an. */
    await this.loginMagicLinkRepository.update(
      { userId: user.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );

    const token = crypto.randomBytes(32).toString('hex');
    await this.loginMagicLinkRepository.save(
      this.loginMagicLinkRepository.create({
        tokenHash: this.hashToken(token),
        userId: user.id,
        expiresAt: new Date(Date.now() + MAGIC_LINK_EXPIRY_MINUTES * 60 * 1000),
        usedAt: null,
        requestedIp: requestedIp ?? null,
      }),
    );

    const appUrl =
      this.configService.get<string>('APP_URL') || 'http://localhost:3000';
    await this.emailService.sendLoginMagicLinkEmail({
      to: user.email,
      firstName: user.firstName,
      loginUrl: `${appUrl}/magic-link?token=${token}`,
      minutesValid: MAGIC_LINK_EXPIRY_MINUTES,
    });

    this.logger.log(`Magic link issued for ${user.email}`);
  }

  /**
   * Anmeldelink einloesen und den zugehoerigen Benutzer liefern.
   *
   * Alle Fehlschlaege enden in derselben Meldung: ob ein Token unbekannt,
   * abgelaufen oder schon benutzt ist, geht den Aufrufer nichts an.
   */
  async consumeLoginMagicLink(token: string): Promise<User> {
    const ungueltig = () =>
      new UnauthorizedException({
        code: ErrorCodes.INVALID_TOKEN,
        reason: ErrorReasons.MAGIC_LINK_INVALID,
        message: 'Dieser Anmeldelink ist ungültig oder abgelaufen',
      });

    if (!token) throw ungueltig();

    const link = await this.loginMagicLinkRepository.findOne({
      where: { tokenHash: this.hashToken(token) },
    });

    if (!link || link.usedAt || link.expiresAt <= new Date()) {
      throw ungueltig();
    }

    /* Einloesen als bedingtes Update: zwei Klicks auf denselben Link —
       etwa durch einen Linkpruefer im Mailserver und den Benutzer
       gleich danach — duerfen nicht beide zu einer Anmeldung fuehren. */
    const eingeloest = await this.loginMagicLinkRepository.update(
      { id: link.id, usedAt: IsNull() },
      { usedAt: new Date() },
    );
    if (!eingeloest.affected) throw ungueltig();

    const user = await this.userRepository.findOne({
      where: { id: link.userId },
      relations: ['userOrganizations', 'userOrganizations.organization'],
    });

    if (!user || !user.isActive) throw ungueltig();

    /* Wer den Link aus dem Postfach geholt hat, hat die Adresse belegt —
       genau das, was die Bestaetigungsmail sonst prueft. Ein zweiter
       Nachweis waere eine Huerde ohne Erkenntnisgewinn. */
    if (!user.emailVerifiedAt) {
      user.emailVerifiedAt = new Date();
    }
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    user.lastLoginAt = new Date();
    await this.userRepository.save(user);

    return user;
  }

  /**
   * Ausweis fuer den zweiten Anmeldeschritt.
   *
   * Traegt `typ: '2fa_pending'` (und fuer aeltere Pruefstellen weiterhin
   * `pending2fa`) und wird deshalb ueberall abgewiesen ausser bei den
   * 2FA-Endpunkten. Kurz gueltig, weil er nur eine Code-Eingabe
   * ueberbruecken muss. Seine Kennung (`jti`) ist ein offener Schritt in
   * `two_factor_challenges`: dort zaehlen die Fehlversuche, und nach
   * Erfolg ist der Ausweis verbraucht.
   */
  async issueTwoFactorToken(user: User): Promise<string> {
    const challenge = await this.twoFactorService.createChallenge(
      user.id,
      TWO_FACTOR_PENDING_EXPIRY_MINUTES,
    );
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      isSuperAdmin: user.isSuperAdmin,
      typ: TWO_FACTOR_PENDING_TOKEN_TYPE,
      pending2fa: true,
      jti: challenge.id,
    };

    return this.jwtService.sign(payload, {
      expiresIn: TWO_FACTOR_PENDING_EXPIRY_MINUTES * 60,
    });
  }

  /**
   * Braucht dieser Benutzer jetzt einen zweiten Faktor?
   *
   * Ein vertrautes Geraet ueberspringt ihn — erkannt allein an einem vom
   * Server ausgegebenen Geheimnis (Cookie `trustedDevice`), das zu genau
   * diesem Benutzer gehoert und nicht abgelaufen ist. Passt keins, gilt
   * der zweite Faktor.
   */
  async needsTwoFactor(
    user: User,
    trustedDeviceTokens: string[] = [],
  ): Promise<boolean> {
    if (!user.twoFactorEnabled) return false;
    if (trustedDeviceTokens.length === 0) return true;

    return !(await this.twoFactorService.isTrustedDevice(
      user.id,
      trustedDeviceTokens,
    ));
  }

  /**
   * Wie lange der Token noch gaelte, in Millisekunden.
   *
   * Aus dem Token selbst statt aus der Konfiguration: wird die Laufzeit
   * umgestellt, tragen ausgegebene Token weiterhin ihr eigenes Ende, und
   * ein zu kurz gesetzter Sperreintrag liesse sie wieder aufleben.
   */
  private verbleibendeGueltigkeitMs(accessToken: string): number {
    try {
      const { exp } = this.jwtService.decode<{ exp?: number }>(accessToken);
      if (!exp) return 0;
      return Math.max(0, exp * 1000 - Date.now());
    } catch {
      return 0;
    }
  }

  /** Eine neue Sitzung: Zeile in refresh_tokens plus Zugangstoken dazu. */
  private async generateTokens(
    user: User,
    client?: SessionClient,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
  }> {
    const refreshTokenValue = crypto.randomBytes(32).toString('hex');
    const refreshToken = this.refreshTokenRepository.create({
      tokenHash: this.hashToken(refreshTokenValue),
      user,
      userId: user.id,
      expiresAt: this.refreshTokenExpiry(),
      ...sessionColumns(client),
    });
    // Zuerst speichern: die Kennung der Zeile kommt als `sid` in den
    // Zugangstoken.
    await this.refreshTokenRepository.save(refreshToken);

    return {
      accessToken: this.signAccessToken(user, refreshToken.id),
      refreshToken: refreshTokenValue,
    };
  }

  private signAccessToken(user: User, sessionId: string): string {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      isSuperAdmin: user.isSuperAdmin,
      /* Eine eigene Nummer je ausgegebenem Token.
         Ohne sie enthielt die Nutzlast nichts Eindeutiges: zwei
         Anmeldungen innerhalb derselben Sekunde ergaben zeichengleiche
         Token, weil auch `iat` nur auf Sekunden genau ist. Zwei Geraete
         teilten sich dann buchstaeblich denselben Ausweis — und das
         Abmelden am einen sperrte das andere mit aus. */
      jti: crypto.randomUUID(),
      /* Die Sitzung (Zeile in refresh_tokens), zu der dieser Token gehoert.
         Daran erkennt die Sitzungsliste "dieses Geraet", und "alle anderen
         abmelden" laesst genau diese Sitzung stehen. */
      sid: sessionId,
      typ: ACCESS_TOKEN_TYPE,
    };
    return this.jwtService.sign(payload);
  }

  private refreshTokenExpiry(): Date {
    return new Date(
      Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
    );
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async generateOrganizationSlug(name: string): Promise<string> {
    const baseSlug = name
      .toLowerCase()
      .replace(/[äöü]/g, (match) => {
        const map: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue' };
        return map[match];
      })
      .replace(/ß/g, 'ss')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    let slug = baseSlug;
    let counter = 1;

    while (await this.organizationRepository.findOne({ where: { slug } })) {
      slug = `${baseSlug}-${counter}`;
      counter++;
    }

    return slug;
  }

  private generateSupportPin(): string {
    // Sechsstellig wie bisher (100000–999999), aber aus crypto statt Math.random.
    return crypto.randomInt(100000, 1000000).toString();
  }

  private parseExpiryToSeconds(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) return 1800; // Default 30 minutes

    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case 's':
        return value;
      case 'm':
        return value * 60;
      case 'h':
        return value * 60 * 60;
      case 'd':
        return value * 24 * 60 * 60;
      default:
        return 1800;
    }
  }
}
