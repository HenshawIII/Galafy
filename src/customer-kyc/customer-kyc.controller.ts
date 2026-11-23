import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  ValidationPipe,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiBody,
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CustomerKycService } from './customer-kyc.service.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { CreateCustomerDto } from './dto/create-customer.dto.js';
import { UpdateCustomerNameDto, UpdateCustomerContactsDto } from './dto/update-customer.dto.js';
import { GetAllCustomersQueryDto } from './dto/customer-query.dto.js';
import {
  StartTier1Dto,
  StartTier2Dto,
  StartTier3Dto,
  StartCombinedTierDto,
} from './dto/kyc-utility.dto.js';

@ApiTags('customers')
@Controller('customer-kyc')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('bearer')
@ApiUnauthorizedResponse({ description: 'Unauthorized - Invalid or expired token. Please log in again.' })
export class CustomerKycController {
  constructor(private readonly customerKycService: CustomerKycService) {}

  @Post()
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: 'Create a new customer (Tier 0)' })
  @ApiResponse({
    status: 201,
    description: 'Customer created successfully',
    schema: {
      example: {
        id: 'customer-uuid',
        userId: 'user-uuid',
        providerCustomerId: null,
        firstName: 'John',
        lastName: 'Doe',
        tier: 'Tier_0',
        providerTierCode: 0,
        createdAt: '2025-01-25T10:00:00.000Z',
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Bad request or customer already exists' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized - Invalid or expired token. Please log in again.' })
  @ApiBody({
    schema: {
      properties: {
        userId: { type: 'string' },
        firstName: { type: 'string' },
        lastName: { type: 'string' },
        middleName: { type: 'string' },
        dob: { type: 'string' },
        city: { type: 'string' },
        address: { type: 'string' },
        mobileNumber: { type: 'string' },
        emailAddress: { type: 'string' },
      },
    },
  })
  async createCustomer(@Request() req: any, @Body(ValidationPipe) createCustomerDto: CreateCustomerDto) {
    // Extract userId from JWT token
    const userId = req.user?.id;
    if (!userId) {
      throw new Error('User ID is required. Please ensure you are authenticated.');
    }
    return this.customerKycService.createCustomer(userId, createCustomerDto);
  }

  @Get('user/:userId')
  @ApiExcludeEndpoint()
  async getCustomerByUserId(@Param('userId') userId: string) {
    return this.customerKycService.getCustomerByUserId(userId);
  }

  @Get(':id')
  @ApiExcludeEndpoint()
  async getCustomerById(@Param('id') id: string) {
    return this.customerKycService.getCustomerById(id);
  }

  @Get()
  @ApiExcludeEndpoint()
  @ApiResponse({ status: 200, description: 'List of customers' })
  async getAllCustomers(@Query(ValidationPipe) query: GetAllCustomersQueryDto) {
    return this.customerKycService.getAllCustomers(query);
  }

  @Patch('name')
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: 'Update customer name and date of birth' })
  @ApiBody({ type: UpdateCustomerNameDto })
  @ApiResponse({
    status: 200,
    description: 'Customer name and/or date of birth updated successfully',
    schema: {
      example: {
        id: 'customer-uuid',
        userId: 'user-uuid',
        providerCustomerId: null,
        firstName: 'John',
        lastName: 'Doe',
        middleName: 'Michael',
        dob: '1990-01-15T00:00:00.000Z',
        updatedAt: '2025-01-25T10:00:00.000Z',
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @ApiResponse({ status: 404, description: 'Customer not found' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized - Invalid or expired token. Please log in again.' })
  async updateCustomerName(@Request() req: any, @Body(ValidationPipe) updateDto: UpdateCustomerNameDto) {
    const userId = req.user?.id;
    if (!userId) {
      throw new Error('User ID is required. Please ensure you are authenticated.');
    }
    return this.customerKycService.updateCustomerNameByUserId(userId, updateDto);
  }

  @Patch(':id/contacts')
  @ApiExcludeEndpoint()
  async updateCustomerContacts(@Param('id') id: string, @Body(ValidationPipe) updateDto: UpdateCustomerContactsDto) {
    return this.customerKycService.updateCustomerContacts(id, updateDto);
  }

  @Get('kyc-status')
  @ApiOperation({ summary: 'Get customer KYC status' })
  @ApiResponse({
    status: 200,
    description: 'KYC status retrieved successfully',
    schema: {
      example: {
        customerId: 'uuid',
        tier: 'Tier_2',
        tier2UpgradeStatus: 'COMPLETED',
        tier3UpgradeStatus: null,
        hasTier3Benefits: false,
      },
    },
  })
  @ApiResponse({ status: 404, description: 'Customer not found' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized - Invalid or expired token. Please log in again.' })
  async getCustomerKycStatus(@Request() req: any) {
    const userId = req.user?.id;
    if (!userId) {
      throw new Error('User ID is required. Please ensure you are authenticated.');
    }
    return this.customerKycService.getCustomerKycStatusByUserId(userId);
  }

  @Post('kyc/tier1/start')
  @ApiOperation({ summary: 'Start Tier 1 (BVN + callback-driven account creation)' })
  @ApiBody({ type: StartTier1Dto })
  @ApiResponse({
    status: 200,
    description: 'Returns { success: true }. App opens face verification URL with static cb_uri from config.',
  })
  @ApiResponse({ status: 409, description: 'Already registered for this channel' })
  async startTier1(@Request() req: any, @Body(ValidationPipe) dto: StartTier1Dto) {
    const userId = req.user?.id;
    if (!userId) throw new Error('User ID is required. Please ensure you are authenticated.');
    return this.customerKycService.startTier1(userId, dto);
  }

  @Post('kyc/combined-tier/start')
  @ApiOperation({
    summary: 'Start combined Tier 1+2 partnership KYC (Tier_0 only)',
    description:
      'One-shot BVN + NIN + live face + residential address via ALAT tier2-partnershipaccount-withoutOtp-v2. Lands on Tier_3 PENDING; NUBAN via account-creation callback; Tier 3 COMPLETED via account-upgrade webhook.',
  })
  @ApiBody({ type: StartCombinedTierDto })
  @ApiResponse({
    status: 200,
    description: 'Combined KYC submitted; tier Tier_3 with tier3UpgradeStatus PENDING',
    schema: {
      example: {
        success: true,
        correlationId: 'corr-id-123',
        trackingId: 'tracking-uuid',
        accountGenerationStatus: 'PENDING',
        addressVerificationStatus: 'PENDING',
        tier: 'Tier_3',
        tier3UpgradeStatus: 'PENDING',
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Not Tier_0 or invalid payload' })
  @ApiResponse({ status: 409, description: 'Duplicate phone/email/BVN' })
  async startCombinedTier(@Request() req: any, @Body(ValidationPipe) dto: StartCombinedTierDto) {
    const userId = req.user?.id;
    if (!userId) throw new Error('User ID is required. Please ensure you are authenticated.');
    return this.customerKycService.startCombinedTier(userId, {
      bvn: dto.bvn,
      nin: dto.nin,
      phoneNumber: dto.phoneNumber,
      emailAddress: dto.emailAddress,
      residentialAddress: dto.residentialAddress as Record<string, string | undefined>,
      liveImageOfFace: dto.liveImageOfFace,
      correlationId: dto.correlationId,
    });
  }

  @Get('reference/dropdown')
  @ApiOperation({
    summary:
      'Get full dropdown reference (countryModel with all lists). Prefer reference/countries, states, lga, cities for smaller payloads.',
  })
  @ApiResponse({
    status: 200,
    description: 'countryModel with countryList, stateList, lgaList, lcdaList, cityList, housingTypes',
  })
  async getDropdown(@Request() req: any) {
    return this.customerKycService.getDropdownReference();
  }

  @Get('reference/countries')
  @ApiOperation({ summary: 'Get countries from KYC dropdown (cached)' })
  @ApiResponse({ status: 200, description: 'List of countries (id, countryCode, countryName)' })
  async getReferenceCountries() {
    return this.customerKycService.getReferenceCountries();
  }

  @Get('reference/states')
  @ApiOperation({ summary: 'Get states from KYC dropdown (mostly Nigeria)' })
  @ApiResponse({ status: 200, description: 'List of states (id, name, finacleCode, country)' })
  async getReferenceStates() {
    return this.customerKycService.getReferenceStates();
  }

  @Get('reference/lga')
  @ApiOperation({ summary: 'Get LGAs by state' })
  @ApiQuery({ name: 'stateId', required: true, description: 'State id from reference/states' })
  @ApiResponse({ status: 200, description: 'List of LGAs for the given state' })
  async getReferenceLga(@Query('stateId') stateId: string) {
    const id = parseInt(stateId, 10);
    if (Number.isNaN(id)) throw new BadRequestException('stateId must be a number');
    return this.customerKycService.getReferenceLgaByState(id);
  }

  @Get('reference/cities')
  @ApiOperation({ summary: 'Get cities by state' })
  @ApiQuery({ name: 'stateId', required: true, description: 'State id from reference/states' })
  @ApiResponse({ status: 200, description: 'List of cities for the given state' })
  async getReferenceCities(@Query('stateId') stateId: string) {
    const id = parseInt(stateId, 10);
    if (Number.isNaN(id)) throw new BadRequestException('stateId must be a number');
    return this.customerKycService.getReferenceCityByState(id);
  }

  @Get('account-details')
  @ApiOperation({ summary: 'Get partner account KYC status from account-upgrade API' })
  @ApiResponse({
    status: 200,
    description: 'Partner account status (accountNumber, accountName, accountTier, accountStatus, restrictionStatus)',
  })
  async getAccountDetails(@Request() req: any) {
    const userId = req.user?.id;
    if (!userId) throw new Error('User ID is required. Please ensure you are authenticated.');
    return this.customerKycService.getAccountDetails(userId);
  }

  @Post('kyc/tier2')
  @ApiOperation({ summary: 'Submit Tier 2 account upgrade (NIN + face)' })
  @ApiBody({ type: StartTier2Dto })
  @ApiResponse({
    status: 200,
    description: 'Tier 2 upgrade completed; tier2UpgradeStatus set to COMPLETED',
    schema: {
      example: {
        tier: 'Tier_2',
        tier2UpgradeStatus: 'COMPLETED',
        message: 'Tier 2 upgrade completed successfully.',
        addressVerificationStatus: 'PENDING',
      },
    },
  })
  async startTier2(@Request() req: any, @Body(ValidationPipe) dto: StartTier2Dto) {
    const userId = req.user?.id;
    if (!userId) throw new Error('User ID is required. Please ensure you are authenticated.');
    return this.customerKycService.startTier2(userId, {
      nin: dto.nin,
      bvn: dto.bvn,
      liveImageOfFace: dto.liveImageOfFace,
    });
  }

  @Post('kyc/tier3')
  @ApiOperation({ summary: 'Submit Tier 3 account upgrade (residential address)' })
  @ApiBody({ type: StartTier3Dto })
  @ApiResponse({
    status: 200,
    description: 'Tier 3 submitted; tier3UpgradeStatus PENDING until admin approval',
  })
  async startTier3(@Request() req: any, @Body(ValidationPipe) dto: StartTier3Dto) {
    const userId = req.user?.id;
    if (!userId) throw new Error('User ID is required. Please ensure you are authenticated.');
    return this.customerKycService.startTier3(userId, {
      residentialAddress: dto.residentialAddress as Record<string, string | undefined>,
    });
  }
}
