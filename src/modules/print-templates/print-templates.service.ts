import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  Organization,
  PrintTemplate,
  User,
  UserOrganization,
} from '../../database/entities';
import { PrintTemplateType } from '../../database/entities/print-template.entity';
import { OrganizationRole } from '../../database/entities/user-organization.entity';
import { ErrorCodes, ErrorReasons } from '../../common/constants/error-codes';
import {
  PaginationDto,
  PaginatedResult,
  createPaginatedResult,
} from '../../common/dto/pagination.dto';
import { CreatePrintTemplateDto, UpdatePrintTemplateDto } from './dto';
import { GatewayService } from '../gateway/gateway.service';
import { agentTemplateMap } from '../print-jobs/builtin-templates';
import { orgCurrency } from '../../common/currency';

@Injectable()
export class PrintTemplatesService {
  private readonly logger = new Logger(PrintTemplatesService.name);

  constructor(
    @InjectRepository(PrintTemplate)
    private readonly printTemplateRepository: Repository<PrintTemplate>,
    @InjectRepository(UserOrganization)
    private readonly userOrganizationRepository: Repository<UserOrganization>,
    @Inject(forwardRef(() => GatewayService))
    private readonly gatewayService: GatewayService,
  ) {}

  /** Build the {type → Jinja2 source} dict and push to all agents in the org
   *  so they update their server-template cache without a restart. */
  private async pushTemplatesToAgents(organizationId: string): Promise<void> {
    try {
      const all = await this.printTemplateRepository.find({
        where: { organizationId },
      });
      const organization = await this.printTemplateRepository.manager.findOne(
        Organization,
        {
          where: { id: organizationId },
          select: ['id', 'country', 'settings'],
        },
      );
      // Wie GET /device-api/templates: mit TSE-Block, Zahlart-Anzeigename
      // und den mitgelieferten Vorlagen (sonst fehlte eigenen Bons bis zum
      // Neustart des Agenten der TSE-Block).
      const templates = agentTemplateMap(all, {
        country: organization?.country,
        currency: orgCurrency(organization).code,
      });
      this.gatewayService.pushTemplatesToAgents(organizationId, templates);
    } catch (err) {
      this.logger.warn(
        `Failed to push templates to agents for org ${organizationId}: ${(err as Error).message}`,
      );
    }
  }

  async create(
    organizationId: string,
    createDto: CreatePrintTemplateDto,
    user: User,
  ): Promise<PrintTemplate> {
    await this.checkAdmin(organizationId, user.id);

    // If this is marked as default, unset other defaults of the same type
    if (createDto.isDefault) {
      await this.unsetDefaultsForType(organizationId, createDto.type);
    }

    const template = this.printTemplateRepository.create({
      organizationId,
      name: createDto.name,
      type: createDto.type,
      template: createDto.template || {},
      isDefault: createDto.isDefault || false,
    });

    await this.printTemplateRepository.save(template);
    this.logger.log(
      `Print template created: ${template.name} (${template.id})`,
    );

    await this.pushTemplatesToAgents(organizationId);

    return template;
  }

  async findAll(
    organizationId: string,
    user: User,
    pagination: PaginationDto,
  ): Promise<PaginatedResult<PrintTemplate>> {
    await this.checkMembership(organizationId, user.id);

    const { page = 1, limit = 50 } = pagination;
    const skip = (page - 1) * limit;

    const [items, total] = await this.printTemplateRepository.findAndCount({
      where: { organizationId },
      skip,
      take: limit,
      order: { type: 'ASC', name: 'ASC' },
    });

    return createPaginatedResult(items, total, page, limit);
  }

  async findOne(
    organizationId: string,
    templateId: string,
    user: User,
  ): Promise<PrintTemplate> {
    await this.checkMembership(organizationId, user.id);

    const template = await this.printTemplateRepository.findOne({
      where: { id: templateId, organizationId },
    });

    if (!template) {
      throw new NotFoundException({
        code: ErrorCodes.NOT_FOUND,
        reason: ErrorReasons.PRINT_TEMPLATE_NOT_FOUND,
        message: 'Druckvorlage nicht gefunden',
      });
    }

    return template;
  }

  async findDefaultByType(
    organizationId: string,
    type: PrintTemplateType,
  ): Promise<PrintTemplate | null> {
    return this.printTemplateRepository.findOne({
      where: { organizationId, type, isDefault: true },
    });
  }

  async update(
    organizationId: string,
    templateId: string,
    updateDto: UpdatePrintTemplateDto,
    user: User,
  ): Promise<PrintTemplate> {
    await this.checkAdmin(organizationId, user.id);

    const template = await this.findOne(organizationId, templateId, user);

    // If this is being set as default, unset other defaults of the same type
    if (updateDto.isDefault && !template.isDefault) {
      await this.unsetDefaultsForType(organizationId, template.type);
    }

    Object.assign(template, updateDto);
    await this.printTemplateRepository.save(template);

    this.logger.log(
      `Print template updated: ${template.name} (${template.id})`,
    );

    await this.pushTemplatesToAgents(organizationId);

    return template;
  }

  async remove(
    organizationId: string,
    templateId: string,
    user: User,
  ): Promise<void> {
    await this.checkAdmin(organizationId, user.id);

    const template = await this.findOne(organizationId, templateId, user);
    await this.printTemplateRepository.remove(template);

    this.logger.log(
      `Print template deleted: ${template.name} (${template.id})`,
    );

    await this.pushTemplatesToAgents(organizationId);
  }

  async preview(
    organizationId: string,
    templateId: string,
    user: User,
  ): Promise<{ html: string }> {
    await this.checkMembership(organizationId, user.id);

    const template = await this.findOne(organizationId, templateId, user);

    // Generate preview HTML based on template definition
    // For now, return a simple preview
    const html = this.generatePreviewHtml(template);

    return { html };
  }

  private generatePreviewHtml(template: PrintTemplate): string {
    // Basic preview generation - in production this would render the actual template
    return `
      <div style="font-family: monospace; padding: 20px; border: 1px solid #ccc; max-width: 300px;">
        <h3>${template.name}</h3>
        <p>Typ: ${template.type}</p>
        <hr/>
        <p style="text-align: center;">--- Vorschau ---</p>
        <p>Bestellnummer: #001</p>
        <p>Tisch: 12</p>
        <hr/>
        <p>1x Beispielprodukt</p>
        <p>2x Weiteres Produkt</p>
        <hr/>
        <p style="text-align: center;">Danke für deinen Einkauf!</p>
      </div>
    `;
  }

  private async unsetDefaultsForType(
    organizationId: string,
    type: PrintTemplateType,
  ): Promise<void> {
    await this.printTemplateRepository.update(
      { organizationId, type, isDefault: true },
      { isDefault: false },
    );
  }

  private async checkMembership(
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await this.userOrganizationRepository.findOne({
      where: { organizationId, userId },
    });

    if (!membership) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.ORGANIZATION_ACCESS_DENIED,
        message: 'Kein Zugriff auf diese Organisation',
      });
    }
  }

  private async checkAdmin(
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await this.userOrganizationRepository.findOne({
      where: { organizationId, userId },
    });

    if (!membership) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.ORGANIZATION_ACCESS_DENIED,
        message: 'Kein Zugriff auf diese Organisation',
      });
    }

    if (membership.role !== OrganizationRole.ADMIN) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        reason: ErrorReasons.INSUFFICIENT_PERMISSIONS,
        message: 'Keine ausreichenden Berechtigungen',
      });
    }
  }
}
