import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import type { Request } from 'express';
import { AdminService } from './admin.service';
import { PrintersService } from '../printers/printers.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import {
  QueryOrganizationsDto,
  QueryUsersDto,
  QueryInvoicesAdminDto,
  QueryAuditLogsDto,
  SetDiscountDto,
  SetOrganizationCurrencyAdminDto,
  AccessOrganizationDto,
  UpdateOrganizationAdminDto,
  UpdateUserAdminDto,
  CreateSubscriptionConfigDto,
  UpdateSubscriptionConfigDto,
  UpdateNotificationSettingsDto,
  SetOperatingModeDto,
  SetOrganizationCountryAdminDto,
} from './dto';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { User } from '../../database/entities';
import { SaasOnly } from '../../common/decorators/saas-only.decorator';
import { OperatingModeService } from '../organizations/operating-mode/operating-mode.service';
import { CountryService } from '../organizations/country/country.service';

@ApiTags('Admin')
@ApiBearerAuth('JWT-auth')
@Controller('admin')
@UseGuards(SuperAdminGuard)
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly printersService: PrintersService,
    private readonly platformSettingsService: PlatformSettingsService,
    private readonly operatingModeService: OperatingModeService,
    private readonly countryService: CountryService,
  ) {}

  private getClientInfo(req: Request): { ip: string; userAgent?: string } {
    const ip =
      (req as { ip?: string }).ip || req.socket?.remoteAddress || '0.0.0.0';
    const userAgent = req.headers['user-agent'];
    return { ip, userAgent };
  }

  // === Organizations ===

  @SaasOnly()
  @Get('organizations')
  async findAllOrganizations(@Query() queryDto: QueryOrganizationsDto) {
    const result = await this.adminService.findAllOrganizations(queryDto);
    return {
      data: result.data,
      meta: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        pages: Math.ceil(result.total / result.limit),
      },
    };
  }

  @SaasOnly()
  @Get('organizations/:id')
  async getOrganization(@Param('id') id: string) {
    const org = await this.adminService.getOrganization(id);
    return { data: org };
  }

  @SaasOnly()
  @Patch('organizations/:id')
  async updateOrganization(
    @Param('id') id: string,
    @Body() updateDto: UpdateOrganizationAdminDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const org = await this.adminService.updateOrganization(
      id,
      updateDto,
      user.id,
      ip,
      userAgent,
    );
    return { data: org };
  }

  /**
   * Betriebsart wechseln (Support, mit Grund). Gleiche Regeln wie fuer den
   * Verein: in Deutschland `full` nur mit aktiver TSE.
   */
  @SaasOnly()
  @Patch('organizations/:id/operating-mode')
  @ApiOperation({
    summary: 'Switch the operating mode, logged with reason',
    description:
      'Nur Support (Super-Admin). Betriebsart `orders_only`, `cashless` oder `full` (in Deutschland nur mit aktiver Cloud-TSE, sonst 403 TSE_REQUIRED_FOR_CASH). Steht mit Zeitpunkt, Person und Grund im Verlauf und im Admin-Protokoll.',
  })
  async setOperatingMode(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetOperatingModeDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const state = await this.operatingModeService.adminSetMode(
      id,
      dto.mode,
      dto.reason,
      user,
      { ipAddress: ip, userAgent: userAgent ?? null },
    );
    return { data: state };
  }

  @SaasOnly()
  @Get('organizations/:id/operating-mode/history')
  @ApiOperation({
    summary: 'Operating mode and country change log (newest first)',
  })
  async getOperatingModeHistory(@Param('id', ParseUUIDPipe) id: string) {
    const [state, history, countryHistory] = await Promise.all([
      this.operatingModeService.stateOf(id),
      this.operatingModeService.history(id),
      this.countryService.history(id),
    ]);
    return { data: { state, history, countryHistory } };
  }

  /**
   * Land einer Organisation aendern. Der Verein selbst kann es nur einmal
   * setzen (solange keins hinterlegt ist); danach nur hier, mit Grund.
   */
  @SaasOnly()
  @Patch('organizations/:id/country')
  @ApiOperation({
    summary: 'Change the country of an organization (logged with reason)',
    description:
      'Nur Support (Super-Admin). Das Land bestimmt die wählbaren Betriebsarten (Deutschland: Bargeld nur mit Cloud-TSE) und die Steuersätze. Die Währung muss danach zum Land passen (sonst `currency` mitschicken, 400 CURRENCY_NOT_ALLOWED); eine bewusst abweichende Währung bleibt nur außerhalb Deutschlands. Ändert sich die Währung nach Geldbewegung, nur mit `confirmMoneyMoved: true` (sonst 409 CURRENCY_LOCKED). Steht mit Grund im Verlauf und im Admin-Protokoll.',
  })
  async setOrganizationCountry(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetOrganizationCountryAdminDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    await this.countryService.adminSetCountry(
      id,
      dto.country,
      dto.reason,
      user,
      { ipAddress: ip, userAgent: userAgent ?? null },
      dto.currency,
      dto.confirmMoneyMoved === true,
    );
    return { data: await this.operatingModeService.stateOf(id) };
  }

  /**
   * Waehrung einer Organisation setzen, auch abweichend vom Land. Der Verein
   * selbst darf nur Waehrungen seines Landes waehlen und nicht mehr aendern,
   * sobald Geld bewegt wurde.
   */
  @SaasOnly()
  @Patch('organizations/:id/currency')
  @ApiOperation({
    summary: 'Set the currency of an organization (override, logged)',
    description:
      'Nur Support (Super-Admin). Setzt eine unterstützte Währung, auch abweichend vom Land; steht mit Grund im Admin-Protokoll (organization_currency_override). Deutsche Organisationen (auch ohne Land) bleiben bei EUR, weil Cloud-TSE und DSFinV-K keine andere Währung kennen (400 CURRENCY_NOT_ALLOWED). Nach Geldbewegung nur mit `confirmMoneyMoved: true` (sonst 409 CURRENCY_LOCKED); die Bestätigung steht im Protokoll. Weicht die Währung vom Land ab, entfällt für den Verein danach die Prüfung gegen das Land; die Vorgabe des Landes hebt diese Ausnahme wieder auf.',
  })
  async setOrganizationCurrency(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetOrganizationCurrencyAdminDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const org = await this.adminService.setOrganizationCurrency(
      id,
      dto,
      user.id,
      ip,
      userAgent,
    );
    return { data: org };
  }

  @SaasOnly()
  @Patch('organizations/:id/discount')
  async setDiscount(
    @Param('id') id: string,
    @Body() discountDto: SetDiscountDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const org = await this.adminService.setDiscount(
      id,
      discountDto,
      user.id,
      ip,
      userAgent,
    );
    return { data: org };
  }

  @SaasOnly()
  @Delete('organizations/:id/discount')
  async removeDiscount(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const org = await this.adminService.removeDiscount(
      id,
      user.id,
      ip,
      userAgent,
    );
    return { data: org };
  }

  @SaasOnly()
  @Post('organizations/:id/access')
  async accessWithPin(
    @Param('id') id: string,
    @Body() accessDto: AccessOrganizationDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    await this.adminService.accessOrganizationWithPin(
      id,
      accessDto,
      user.id,
      ip,
      userAgent,
    );
    return { data: { success: true } };
  }

  @SaasOnly()
  @Get('organizations/:id/impersonate')
  async impersonate(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const token = await this.adminService.impersonateOrganization(
      id,
      user.id,
      ip,
      userAgent,
    );
    return { data: { impersonateToken: token } };
  }

  // === Users ===

  @Get('users')
  async findAllUsers(@Query() queryDto: QueryUsersDto) {
    const result = await this.adminService.findAllUsers(queryDto);
    return {
      data: result.data,
      meta: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        pages: Math.ceil(result.total / result.limit),
      },
    };
  }

  @Get('users/:id')
  async getUser(@Param('id') id: string) {
    const user = await this.adminService.getUser(id);
    return { data: user };
  }

  @Patch('users/:id')
  async updateUser(
    @Param('id') id: string,
    @Body() updateDto: UpdateUserAdminDto,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const updated = await this.adminService.updateUser(
      id,
      updateDto,
      user.id,
      ip,
      userAgent,
    );
    return { data: updated };
  }

  @Post('users/:id/unlock')
  async unlockUser(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const unlocked = await this.adminService.unlockUser(
      id,
      user.id,
      ip,
      userAgent,
    );
    return { data: unlocked };
  }

  // === Invoices ===

  @SaasOnly()
  @Get('invoices')
  async findAllInvoices(@Query() queryDto: QueryInvoicesAdminDto) {
    const result = await this.adminService.findAllInvoices(queryDto);
    return {
      data: result.data,
      meta: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        pages: Math.ceil(result.total / result.limit),
      },
    };
  }

  @SaasOnly()
  @Post('invoices/:id/mark-paid')
  async markInvoicePaid(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Req() req: unknown,
  ) {
    const { ip, userAgent } = this.getClientInfo(req as Request);
    const invoice = await this.adminService.markInvoicePaid(
      id,
      user.id,
      ip,
      userAgent,
    );
    return { data: invoice };
  }

  // === Devices (Admin) ===

  @Get('devices')
  async findAllDevices(
    @Query('type') type?: string,
    @Query('unassigned') unassigned?: string,
  ) {
    const devices = await this.adminService.findAllDevices({
      type,
      unassigned: unassigned === 'true',
    });
    return { data: devices };
  }

  @Delete('devices/:id')
  async deleteDevice(@Param('id') id: string) {
    await this.adminService.deleteDevice(id);
    return { data: { success: true } };
  }

  // === Printers (Admin) ===

  /** Reine Uebersicht: Agents und Drucker je Organisation, online-Status. */
  @Get('printers')
  async printerOverview(@Query('organizationId') organizationId?: string) {
    const result = await this.adminService.printerOverview({ organizationId });
    return { data: result };
  }

  @Post('printers/:id/test')
  async testPrintAdmin(@Param('id') id: string) {
    const result = await this.printersService.testPrintAsAdmin(id);
    return { data: result };
  }

  // === Statistics ===

  @Get('stats/overview')
  async getOverviewStats() {
    const stats = await this.adminService.getOverviewStats();
    return { data: stats };
  }

  @SaasOnly()
  @Get('stats/revenue')
  async getRevenueStats(
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const stats = await this.adminService.getRevenueStats(startDate, endDate);
    return { data: stats };
  }

  // === Audit Logs ===

  @Get('audit-logs')
  async findAuditLogs(@Query() queryDto: QueryAuditLogsDto) {
    const result = await this.adminService.findAuditLogs(queryDto);
    return {
      data: result.data,
      meta: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        pages: Math.ceil(result.total / result.limit),
      },
    };
  }

  // === Subscription Config ===

  @SaasOnly()
  @Get('subscription-config')
  async getSubscriptionConfig() {
    const config = await this.adminService.getSubscriptionConfig();
    return { data: config };
  }

  @SaasOnly()
  @Get('subscription-configs')
  async getAllSubscriptionConfigs() {
    const configs = await this.adminService.getAllSubscriptionConfigs();
    return { data: configs };
  }

  @SaasOnly()
  @Post('subscription-config')
  async createSubscriptionConfig(
    @Body() createDto: CreateSubscriptionConfigDto,
  ) {
    const config = await this.adminService.createSubscriptionConfig(createDto);
    return { data: config };
  }

  @SaasOnly()
  @Patch('subscription-config')
  async upsertSubscriptionConfig(
    @Body() updateDto: UpdateSubscriptionConfigDto,
  ) {
    const config = await this.adminService.upsertSubscriptionConfig(updateDto);
    return { data: config };
  }

  @SaasOnly()
  @Patch('subscription-config/:id')
  async updateSubscriptionConfig(
    @Param('id') id: string,
    @Body() updateDto: UpdateSubscriptionConfigDto,
  ) {
    const config = await this.adminService.updateSubscriptionConfig(
      id,
      updateDto,
    );
    return { data: config };
  }

  @SaasOnly()
  @Delete('subscription-config/:id')
  async deleteSubscriptionConfig(@Param('id') id: string) {
    await this.adminService.deleteSubscriptionConfig(id);
    return { data: { success: true } };
  }

  // === Platform Notification Settings ===

  @Get('settings/notifications')
  async getNotificationSettings() {
    const data = await this.platformSettingsService.getNotificationSettings();
    return { data };
  }

  @Patch('settings/notifications')
  async updateNotificationSettings(
    @Body() updateDto: UpdateNotificationSettingsDto,
  ) {
    const data =
      await this.platformSettingsService.updateNotificationSettings(updateDto);
    return { data };
  }
}
