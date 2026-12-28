import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, NoFilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { Public } from '../auth/decorators/public.decorator.js';
import type { AuthUser } from '../auth/types/auth-user.js';
import {
  bookingThrottleLimit,
  checkInThrottleLimit,
  paymentVerifyThrottleLimit,
} from '../common/http/throttle.constants.js';
import { SkipResponseTransform } from '../common/http/skip-response-transform.decorator.js';
import { BffGuard } from './bff.guard.js';
import { MAX_PHOTO } from './codes.js';
import {
  EventCodeDto,
  EventPasswordDto,
  GateArrivalsDto,
  GateScanDto,
  GateSearchDto,
  GuestAnswersDto,
  GuestRefundDto,
  GuestOrderDto,
  GuestPayVerifyDto,
} from './dto/guest-order.dto.js';
import {
  ManageCapacityDto,
  ManageEventDto,
  ManageFormDto,
  ManageNoteDto,
  ManageSlotDto,
  ManageTicketDto,
  StaffActiveDto,
  StaffCreateDto,
  StaffPowersDto,
} from './dto/manage.dto.js';
import { BookingPageDto, CustomerLabelsDto, CustomerPageDto, DraftDto, ReportDto, WaitlistJoinDto } from './dto/insights.dto.js';
import { InsightsService } from './insights.service.js';
import { GateService } from './gate.service.js';
import { StaffService } from './staff.service.js';
import { StoreService } from './store.service.js';
import { WaitlistService } from './waitlist.service.js';
import { WorkspaceService } from './workspace.service.js';

/** A draft carries its photo as text, which is more than a plain body may hold. */
const DraftForm = () => UseInterceptors(NoFilesInterceptor({ limits: { fieldSize: 5_000_000, fields: 5 } }));

@ApiTags('store')
@UseGuards(BffGuard)
@Controller({ version: '1' })
export class StoreController {
  constructor(
    private readonly store: StoreService,
    private readonly team: StaffService,
    private readonly gate: GateService,
    private readonly insights: InsightsService,
    private readonly waitlist: WaitlistService,
    private readonly workspace: WorkspaceService,
  ) {}

  @Public()
  @Get('store/events')
  @ApiOperation({ summary: 'Bookable published events' })
  listEvents() {
    return this.store.listBookable();
  }

  @Public()
  @Get('store/events/:id')
  @ApiOperation({ summary: 'One bookable event by slug or id' })
  getEvent(
    @Param('id') id: string,
    @Headers('x-event-pass') pass: string | undefined,
  ) {
    return this.store.getBookable(id, pass ?? '');
  }

  @Public()
  @Throttle({
    default: { limit: 10, ttl: 60_000 },
  })
  @HttpCode(200)
  @Post('store/events/:id/password')
  async openEvent(@Param('id') id: string, @Body() dto: EventPasswordDto) {
    const pass = await this.store.openEvent(id, dto.password);
    if (!pass) {
      throw new BadRequestException('That password is not right.');
    }
    return { pass };
  }

  @Public()
  @HttpCode(200)
  @Post('store/events/:id/code')
  async useCode(
    @Param('id') id: string,
    @Body() dto: EventCodeDto,
    @Headers('x-event-pass') pass: string | undefined,
  ) {
    return (await this.store.useCode(id, dto.code, pass ?? '')) ?? null;
  }

  @Public()
  @Throttle({ default: { limit: () => bookingThrottleLimit(), ttl: 60_000 } })
  @HttpCode(200)
  @Post('store/events/:id/waitlist')
  joinWaitlist(@Param('id') id: string, @Body() dto: WaitlistJoinDto, @Headers('x-event-pass') pass: string | undefined) {
    return this.waitlist.join(id, dto, pass ?? '');
  }

  @Public()
  @Get('store/landing')
  @ApiOperation({ summary: 'Published events for the landing site' })
  landing() {
    return this.store.landingFeed();
  }

  @Public()
  @Get('store/status')
  status() {
    return {
      paymentsOpen: this.store.paymentsOpen(),
      provider:
        this.store.paymentsOpen() &&
        process.env.PAYMENTS_MODE === 'razorpay'
          ? 'razorpay'
          : this.store.paymentsOpen()
            ? 'test'
            : 'off',
    };
  }

  @Public()
  @SkipResponseTransform()
  @Get('photos/:id')
  async photo(@Param('id') id: string, @Res() res: Response) {
    const image = await this.store.getPhoto(id);
    if (!image) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', image.type);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(image.bytes));
  }

  @Public()
  @Throttle({
    default: { limit: () => bookingThrottleLimit(), ttl: 60_000 },
  })
  @Post('store/orders')
  @ApiOperation({ summary: 'Hold tickets for a guest checkout' })
  placeOrder(
    @Body() dto: GuestOrderDto,
    @Req() request: Request,
    @Headers('x-event-pass') pass: string | undefined,
  ) {
    return this.store.placeGuestOrder(dto, request.ip, pass ?? '');
  }

  // The order page asks every few seconds while a guest pays, so this keeps the wider everyday limit.
  @Public()
  @Get('store/orders/current')
  getOrder(@Headers('x-order-token') token: string | undefined) {
    return this.store.getGuestOrder(token ?? '');
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/cancel')
  cancelOrder(@Headers('x-order-token') token: string | undefined) {
    return this.store.cancelGuestOrder(token ?? '');
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/pay')
  openPay(@Headers('x-order-token') token: string | undefined) {
    return this.store.openGuestPayment(token ?? '');
  }

  @Public()
  @Throttle({
    default: { limit: () => paymentVerifyThrottleLimit(), ttl: 60_000 },
  })
  @HttpCode(200)
  @Post('store/orders/current/verify')
  verifyPay(
    @Headers('x-order-token') token: string | undefined,
    @Body() dto: GuestPayVerifyDto,
  ) {
    return this.store.verifyGuestPayment(token ?? '', dto);
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/pay-test')
  payTest(@Headers('x-order-token') token: string | undefined) {
    return this.store.payGuestTest(token ?? '');
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/take')
  takeFree(@Headers('x-order-token') token: string | undefined) {
    return this.store.takeFreeOrder(token ?? '');
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/refund')
  askRefund(@Headers('x-order-token') token: string | undefined, @Body() dto: GuestRefundDto) {
    return this.store.askRefund(token ?? '', dto.note);
  }

  @Public()
  @HttpCode(200)
  @Post('store/orders/current/answers')
  answers(
    @Headers('x-order-token') token: string | undefined,
    @Body() dto: GuestAnswersDto,
  ) {
    return this.store.answerQuestions(token ?? '', dto.answers);
  }

  @ApiBearerAuth()
  @Get('store/me')
  me(@CurrentUser() user: AuthUser) {
    return this.store.me(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/events')
  listManaged(@CurrentUser() user: AuthUser) {
    return this.store.listManaged(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id')
  getManaged(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.getManaged(user, id);
  }

  @ApiBearerAuth()
  @Post('store/manage/built')
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: MAX_PHOTO } }),
  )
  saveBuilt(
    @CurrentUser() user: AuthUser,
    @Body('payload') payload: string | undefined,
    @UploadedFile() photo?: { buffer: Buffer },
  ) {
    let input: unknown = {};
    try {
      input = JSON.parse(payload ?? '{}');
    } catch {
      throw new BadRequestException('Please check the form.');
    }
    return this.store.saveBuiltEvent(
      user,
      input,
      photo ? { bytes: photo.buffer } : undefined,
    );
  }

  @ApiBearerAuth()
  @Post('store/manage/events')
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: MAX_PHOTO } }),
  )
  saveNew(
    @CurrentUser() user: AuthUser,
    @Body() dto: ManageEventDto,
    @UploadedFile() photo?: { buffer: Buffer },
  ) {
    return this.store.saveEvent(
      user,
      undefined,
      dto,
      photo ? { bytes: photo.buffer } : undefined,
    );
  }

  @ApiBearerAuth()
  @Patch('store/manage/events/:id')
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: MAX_PHOTO } }),
  )
  saveExisting(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ManageEventDto,
    @UploadedFile() photo?: { buffer: Buffer },
  ) {
    return this.store.saveEvent(
      user,
      id,
      dto,
      photo ? { bytes: photo.buffer } : undefined,
    );
  }

  @ApiBearerAuth()
  @Patch('store/manage/events/:id/form')
  saveForm(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ManageFormDto,
  ) {
    return this.store.saveForm(user, id, dto);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/events/:id/publish')
  publish(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.publish(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/events/:id/unpublish')
  unpublish(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.unpublish(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/events/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.cancelEvent(user, id);
  }

  @ApiBearerAuth()
  @Post('store/manage/events/:id/slots')
  addSlot(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ManageSlotDto,
  ) {
    return this.store.addSlot(user, id, dto);
  }

  @ApiBearerAuth()
  @Patch('store/manage/slots/:id')
  setCapacity(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManageCapacityDto,
  ) {
    return this.store.setCapacity(user, id, dto.capacity);
  }

  @ApiBearerAuth()
  @Delete('store/manage/slots/:id')
  deleteSlot(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.deleteSlot(user, id);
  }

  @ApiBearerAuth()
  @Post('store/manage/events/:id/tickets')
  addTicket(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ManageTicketDto,
  ) {
    return this.store.addTicket(user, id, dto);
  }

  @ApiBearerAuth()
  @Patch('store/manage/tickets/:id')
  updateTicket(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManageTicketDto,
  ) {
    return this.store.updateTicket(user, id, dto);
  }

  @ApiBearerAuth()
  @Delete('store/manage/tickets/:id')
  deleteTicket(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.deleteTicket(user, id);
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id/guest-lists')
  guestLists(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.listGuestLists(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/events/:id/guest-lists')
  changeGuestLists(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.store.changeGuestLists(user, id, body);
  }

  @ApiBearerAuth()
  @Get('store/manage/settings')
  settings(@CurrentUser() user: AuthUser) {
    return this.workspace.settings(user);
  }

  @ApiBearerAuth()
  @Patch('store/manage/settings')
  @UseInterceptors(NoFilesInterceptor({ limits: { fieldSize: 1_000_000, fields: 1 } }))
  changeSettings(@CurrentUser() user: AuthUser, @Body('payload') payload: string | undefined) {
    let input: unknown;
    try {
      input = JSON.parse(payload ?? '');
    } catch {
      throw new BadRequestException('Please check the form.');
    }
    return this.workspace.changeSettings(user, input);
  }

  @ApiBearerAuth()
  @Get('store/manage/drafts')
  drafts(@CurrentUser() user: AuthUser) {
    return this.workspace.drafts(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/drafts/:id')
  async draft(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return { draft: await this.workspace.draft(user, { id }) };
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id/draft')
  async eventDraft(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return { draft: await this.workspace.draft(user, { site: id }) };
  }

  @ApiBearerAuth()
  @Post('store/manage/drafts')
  @DraftForm()
  startDraft(@CurrentUser() user: AuthUser, @Body() dto: DraftDto) {
    return this.workspace.saveDraft(user, { data: dto.data, cover: dto.cover });
  }

  @ApiBearerAuth()
  @Put('store/manage/drafts/:id')
  @DraftForm()
  saveDraft(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DraftDto) {
    return this.workspace.saveDraft(user, { id, version: dto.version ?? 0, data: dto.data, cover: dto.cover });
  }

  @ApiBearerAuth()
  @Delete('store/manage/drafts/:id')
  deleteDraft(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.workspace.deleteDraft(user, id);
  }

  @ApiBearerAuth()
  @Get('store/manage/report')
  report(@CurrentUser() user: AuthUser, @Query() ask: ReportDto) {
    return this.insights.report(user, ask);
  }

  @ApiBearerAuth()
  @Get('store/manage/customers')
  customers(@CurrentUser() user: AuthUser, @Query() ask: CustomerPageDto) {
    return this.insights.customers(user, ask);
  }

  @ApiBearerAuth()
  @Get('store/manage/customers/insights')
  customerInsights(@CurrentUser() user: AuthUser) {
    return this.insights.customerInsights(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/customers/:id/about')
  aboutCustomer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.insights.about(user, id);
  }

  @ApiBearerAuth()
  @Put('store/manage/customers/:id/labels')
  saveCustomerLabels(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CustomerLabelsDto) {
    return this.store.saveCustomerLabels(user, id, dto.labels);
  }

  @ApiBearerAuth()
  @Delete('store/manage/customers/:id/news')
  stopNews(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.store.stopNews(user, id);
  }

  @ApiBearerAuth()
  @Get('store/manage/customers/:id')
  customer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.insights.customer(user, id);
  }

  @ApiBearerAuth()
  @Get('store/manage/bookings/page')
  bookingPage(@CurrentUser() user: AuthUser, @Query() ask: BookingPageDto) {
    return this.insights.bookings(user, undefined, ask);
  }

  @ApiBearerAuth()
  @Get('store/manage/bookings/unpaid')
  unpaidHolds(@CurrentUser() user: AuthUser) {
    return this.store.unpaidHolds(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id/bookings/page')
  eventBookingPage(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query() ask: BookingPageDto) {
    return this.insights.bookings(user, id, ask);
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id/waitlist')
  waiting(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.waitlist.list(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/waitlist/:id/offer')
  offerPlace(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.waitlist.offer(user, id);
  }

  @ApiBearerAuth()
  @Delete('store/manage/waitlist/:id')
  leaveWaitlist(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.waitlist.remove(user, id);
  }

  @ApiBearerAuth()
  @Get('store/manage/bookings')
  allBookings(@CurrentUser() user: AuthUser) {
    return this.store.listAllBookings(user);
  }

  @ApiBearerAuth()
  @Get('store/manage/bookings/:id/customer-note')
  customerNote(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.store.customerNote(user, id);
  }

  @ApiBearerAuth()
  @Put('store/manage/bookings/:id/customer-note')
  saveCustomerNote(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManageNoteDto,
  ) {
    return this.store.saveCustomerNote(user, id, dto.note);
  }

  @ApiBearerAuth()
  @Get('store/manage/events/:id/bookings')
  bookings(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('q') search?: string,
  ) {
    return this.store.listBookings(user, id, search ?? '');
  }

  @ApiBearerAuth()
  @SkipResponseTransform()
  @Get('store/manage/events/:id/bookings.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'private, no-store')
  async exportCsv(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const csv = await this.store.bookingsCsv(user, id);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="bookings-${id.replace(/[^a-z0-9-]/g, '')}.csv"`,
    );
    res.send(csv);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/bookings/:id/cancel')
  cancelBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.cancelPaidBooking(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/bookings/:id/tickets')
  sendTickets(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.sendTickets(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/bookings/:id/refund')
  refundBooking(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.refundBooking(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/bookings/:id/refund/decline')
  declineRefund(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.declineRefund(user, id);
  }

  /** Sends some of them. The page asks again until `left` is 0. */
  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/events/:id/refunds')
  refundEvent(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.store.refundEvent(user, id);
  }

  @ApiBearerAuth()
  @Delete('store/manage/customers/:id')
  eraseCustomer(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.insights.erase(user, id);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/manage/bookings/:id/refunded')
  markRefunded(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.store.markRefunded(user, id);
  }

  @ApiBearerAuth()
  @Get('store/staff')
  staff(@CurrentUser() user: AuthUser) {
    return this.team.listStaff(user);
  }

  @ApiBearerAuth()
  @Post('store/staff')
  addStaff(@CurrentUser() user: AuthUser, @Body() dto: StaffCreateDto) {
    return this.team.addStaff(user, dto);
  }

  @ApiBearerAuth()
  @Post('store/staff/:id/password')
  resetStaffPassword(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.team.resetStaffPassword(user, id);
  }

  @ApiBearerAuth()
  @Patch('store/staff/:id')
  setStaff(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StaffActiveDto,
  ) {
    return this.team.setStaffActive(user, id, dto.active);
  }

  @ApiBearerAuth()
  @Patch('store/staff/:id/powers')
  setPowers(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: StaffPowersDto,
  ) {
    return this.team.setPowers(user, id, dto.blocked);
  }

  @ApiBearerAuth()
  @SkipResponseTransform()
  @Get('store/manage/photos/:id')
  async staffPhoto(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    this.store.requireOrganizer(user);
    const image = await this.store.getPhoto(id, true);
    if (!image) {
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', image.type);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(image.bytes));
  }

  @ApiBearerAuth()
  @Get('store/gate/slots')
  gateSlots(@CurrentUser() user: AuthUser) {
    return this.gate.listGateSlots(user);
  }

  @ApiBearerAuth()
  @Get('store/gate/slots/:id')
  async gateSlot(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const [slot] = await this.gate.listGateSlots(user, id);
    return slot ?? null;
  }

  @ApiBearerAuth()
  @Throttle({
    default: { limit: () => checkInThrottleLimit(), ttl: 60_000 },
  })
  @HttpCode(200)
  @Post('store/gate/slots/:id/check-in')
  checkIn(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GateScanDto,
  ) {
    return this.gate.checkIn(user, id, dto.code);
  }

  @ApiBearerAuth()
  @HttpCode(200)
  @Post('store/gate/slots/:id/guests')
  findGuests(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GateSearchDto,
  ) {
    return this.gate.findGuests(user, id, dto.search);
  }

  @ApiBearerAuth()
  @Put('store/gate/slots/:id/arrivals')
  setArrived(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: GateArrivalsDto,
  ) {
    return this.gate.setArrived(user, id, dto.tickets, dto.arrived);
  }
}
