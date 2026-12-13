import {
  PaymentCard,
  PaymentRequest,
  PaymentResponse,
  ThreeDSPaymentRequest,
  ThreeDSInitResponse,
  VerifyCardRequest,
  VerifyCardInitResponse,
  RefundRequest,
  RefundResponse,
  CancelRequest,
  CancelResponse,
  BinCheckResponse,
  InstallmentInfoRequest,
  InstallmentInfoResponse,
  CaptureRequest,
  VoidAuthorizationRequest,
  SaveCardRequest,
  SaveCardResponse,
  ListCardsResponse,
  DeleteCardRequest,
  DeleteCardResponse,
  PaymentStatus,
  ReconciledTransaction,
  ReconciliationListRequest,
  ReconciliationReport,
  ReconciliationRunRequest,
  Currency,
} from '../types';
import { BetterPaymentLogger } from './logger';
import type { RetryConfig } from './retry';
import { HttpClient } from './http';
import { BetterPaymentError, ValidationError } from './errors';
import { PaymentErrorCode, resolveErrorCode } from './error-codes';
import { NETWORK_ERROR_CODE, type FailureResult } from './failure';
import {
  validateCaptureRequest,
  validatePaymentRequest,
  validateRefundAmount,
  type PaymentValidationRules,
} from './validation';
import { randomHex } from './crypto';

/**
 * Configuration fields shared by all providers.
 * Credentials are defined in each provider's own configuration type.
 */
export interface PaymentProviderConfig {
  baseUrl?: string;
  locale?: string;
  logger?: BetterPaymentLogger;
  retry?: RetryConfig;
  /** Custom fetch implementation for API calls. Default: globalThis.fetch. */
  fetch?: typeof fetch;
  /**
   * Validate requests before calling the provider (card, amounts, basket,
   * required fields). Default: true.
   */
  validate?: boolean;
  /** Amount and currency held by verifyCard(). */
  verifyCard?: VerifyCardOptions;
}

/** Amount and currency of the small pre-authorization behind verifyCard() */
export interface VerifyCardOptions {
  /** Amount to hold and release, as a string. Default: '1.00' */
  amount?: string;
  /** Currency of the hold: TRY, USD, EUR or GBP. Default: 'TRY' */
  currency?: string;
}

/**
 * Abstract base class for all payment providers
 */
export abstract class PaymentProvider<
  TConfig extends PaymentProviderConfig = PaymentProviderConfig,
> {
  protected config: TConfig;

  constructor(config: TConfig) {
    this.config = {
      locale: 'tr',
      ...config,
    };
    this.validateConfig();
  }

  /**
   * Validate the configuration. Each provider checks its own required fields.
   */
  protected validateConfig(): void {}

  /**
   * The provider's documented error codes mapped to PaymentErrorCode.
   * Codes missing from the table resolve to UNKNOWN.
   */
  protected errorCodeTable(): Record<string, PaymentErrorCode> {
    return {};
  }

  /**
   * Throws a ValidationError naming the invalid fields, unless validation is
   * disabled with `validate: false`. Call it before building the provider request.
   */
  protected validatePayment(request: PaymentRequest, rules: PaymentValidationRules): void {
    if (this.config.validate === false) return;
    validatePaymentRequest(request, rules, this.constructor.name);
  }

  protected validateRefund(request: RefundRequest): void {
    if (this.config.validate === false) return;
    validateRefundAmount(request?.price, this.constructor.name);
  }

  /** Resolves the normalized code of a failed result */
  protected resolveErrorCode(result: FailureResult): PaymentErrorCode {
    return resolveErrorCode(result.errorCode, this.errorCodeTable());
  }

  /**
   * Adds the normalized `code` to failed results (and to NETWORK_ERROR results,
   * which are pending). Other results are returned unchanged.
   */
  protected withErrorCode<T extends FailureResult>(result: T): T {
    if (result.status !== PaymentStatus.FAILURE && result.errorCode !== NETWORK_ERROR_CODE) {
      return result;
    }
    return { ...result, code: this.resolveErrorCode(result) };
  }

  /**
   * Direct payment (without 3D Secure)
   */
  abstract createPayment(request: PaymentRequest): Promise<PaymentResponse>;

  /**
   * Initialize a 3D Secure payment
   */
  abstract initThreeDSPayment(request: ThreeDSPaymentRequest): Promise<ThreeDSInitResponse>;

  /**
   * Complete a 3D Secure payment (after the callback)
   */
  abstract completeThreeDSPayment(callbackData: unknown): Promise<PaymentResponse>;

  /**
   * Refund a payment
   */
  abstract refund(request: RefundRequest): Promise<RefundResponse>;

  /**
   * Cancel a payment
   */
  abstract cancel(request: CancelRequest): Promise<CancelResponse>;

  /**
   * Query a payment
   */
  abstract getPayment(paymentId: string): Promise<PaymentResponse>;

  /**
   * Creates the fetch-based HTTP client for a provider, with the configured logger,
   * retry policy (idempotent requests only) and fetch implementation.
   */
  protected createHttpClient(
    provider: string,
    options: { timeout: number; headers?: Record<string, string> }
  ): HttpClient {
    return new HttpClient({
      provider,
      baseURL: this.config.baseUrl,
      timeout: options.timeout,
      headers: options.headers,
      fetch: this.config.fetch,
      logger: this.config.logger,
      retry: this.config.retry,
    });
  }

  /**
   * Pre-authorization: blocks the amount on the card without charging it.
   * Charge it later with capture(), or release it with voidAuthorization().
   * A `success` result means the amount is blocked.
   */
  async authorize(_request: PaymentRequest): Promise<PaymentResponse> {
    throw this.notSupported('Pre-authorization');
  }

  /**
   * Pre-authorization with 3D Secure. Complete it with completeThreeDSPayment()
   * as usual; `success` then means the amount is blocked.
   */
  async initThreeDSAuthorize(_request: ThreeDSPaymentRequest): Promise<ThreeDSInitResponse> {
    throw this.notSupported('Pre-authorization');
  }

  /**
   * Verifies a card with a small 3D Secure pre-authorization, held for the
   * configured amount (`verifyCard: { amount, currency }`, default 1 TRY) and
   * released automatically once the authentication succeeds. Complete it with
   * completeThreeDSPayment() as usual. Providers without pre-authorization
   * throw NOT_SUPPORTED.
   */
  async verifyCard(request: VerifyCardRequest): Promise<VerifyCardInitResponse> {
    const base = PaymentProvider.prototype;
    if (
      this.initThreeDSAuthorize === base.initThreeDSAuthorize ||
      this.voidAuthorization === base.voidAuthorization
    ) {
      throw this.notSupported('Card verification', 'no pre-authorization');
    }

    let amount: string;
    let currency: string;
    try {
      amount = this.config.verifyCard?.amount ?? '1.00';
      currency = this.config.verifyCard?.currency ?? Currency.TRY;
      if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0 || !(currency in Currency)) {
        throw new ValidationError('Invalid verifyCard configuration');
      }
      // The verification subset: a card, the buyer IP and the callback URL
      validatePaymentRequest(
        { ...request, price: amount } as PaymentRequest,
        { card: true, saveCard: true, required: ['callbackUrl', 'buyer.ip'] },
        this.constructor.name
      );
    } catch (error) {
      return {
        status: PaymentStatus.FAILURE,
        verification: 'card',
        code: PaymentErrorCode.INVALID_REQUEST,
        errorCode: PaymentErrorCode.INVALID_REQUEST,
        errorMessage: error instanceof Error ? error.message : 'Invalid verifyCard request',
      };
    }

    const conversationId = request.conversationId || `VC${randomHex(8).toUpperCase()}`;
    const address = {
      contactName: `${request.buyer.name} ${request.buyer.surname}`.trim(),
      city: request.buyer.city,
      country: request.buyer.country,
      address: request.buyer.registrationAddress,
    };
    const init = await this.initThreeDSAuthorize({
      price: amount,
      paidPrice: amount,
      currency,
      basketId: conversationId,
      paymentCard: request.paymentCard,
      buyer: request.buyer,
      saveCard: request.saveCard,
      conversationId,
      callbackUrl: request.callbackUrl,
      shippingAddress: address,
      billingAddress: address,
      basketItems: [
        {
          id: conversationId,
          name: 'Card verification',
          category1: 'Card verification',
          itemType: 'VIRTUAL',
          price: amount,
        },
      ],
      installment: 1,
    });
    return { ...init, verification: 'card', amount, currency };
  }

  /** Charges (all or part of) a pre-authorized amount */
  async capture(_request: CaptureRequest): Promise<PaymentResponse> {
    throw this.notSupported('Capture');
  }

  /** Releases a pre-authorization; nothing is charged */
  async voidAuthorization(_request: VoidAuthorizationRequest): Promise<CancelResponse> {
    throw this.notSupported('Voiding a pre-authorization');
  }

  /** Saves a card with the provider without charging it */
  async saveCard(_request: SaveCardRequest): Promise<SaveCardResponse> {
    throw this.notSupported('Card storage');
  }

  /** A customer's saved cards */
  async listCards(_request: { customerToken: string }): Promise<ListCardsResponse> {
    throw this.notSupported('Card storage');
  }

  /** Deletes a saved card */
  async deleteCard(_request: DeleteCardRequest): Promise<DeleteCardResponse> {
    throw this.notSupported('Card storage');
  }

  /**
   * The request's card, for code paths that need card data. Validation normally
   * rejects a missing card first; this keeps the types honest.
   */
  protected cardOf(request: { paymentCard?: PaymentCard }): PaymentCard {
    if (!request.paymentCard) {
      throw new ValidationError('paymentCard is required', undefined, [
        { path: 'paymentCard', message: 'is required' },
      ]);
    }
    return request.paymentCard;
  }

  protected notSupported(feature: string, detail?: string): BetterPaymentError {
    return new BetterPaymentError(
      `${feature} is not supported by this provider${detail ? `: ${detail}` : ''}`,
      'NOT_SUPPORTED'
    );
  }

  /** Validates a capture request (payment id and amount) */
  protected validateCapture(request: CaptureRequest): void {
    if (this.config.validate === false) return;
    validateCaptureRequest(request, this.constructor.name);
  }

  /**
   * Look up a BIN
   */
  async binCheck(_binNumber: string): Promise<BinCheckResponse> {
    throw new BetterPaymentError('BIN check is not supported by this provider', 'NOT_SUPPORTED');
  }

  /**
   * Query installment options
   */
  async installmentInfo(_request: InstallmentInfoRequest): Promise<InstallmentInfoResponse> {
    throw new BetterPaymentError(
      'Installment info is not supported by this provider',
      'NOT_SUPPORTED'
    );
  }

  /**
   * A day range of the provider's transactions, normalized (read-only).
   *
   * No provider implements this itself: the reconciliation sources of
   * `better-payment/reconciliation` do, and `reconciliationPlugin()` routes the
   * operation to them. Providers without a documented transaction-list API
   * therefore answer NOT_SUPPORTED.
   */
  async listTransactions(_request: ReconciliationListRequest): Promise<ReconciledTransaction[]> {
    throw this.notSupported(
      'Daily transaction lists',
      'no transaction-list API is documented for this provider'
    );
  }

  /**
   * Matches local orders against the provider's transaction list (read-only).
   * Needs `reconciliationPlugin()` from `better-payment/reconciliation`.
   */
  async reconcile(_request: ReconciliationRunRequest): Promise<ReconciliationReport> {
    throw this.notSupported(
      'Reconciliation',
      'configure reconciliationPlugin({ sources }) from better-payment/reconciliation'
    );
  }
}
