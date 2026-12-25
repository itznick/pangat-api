// ─────────────────────────────────────────────────────────────────────────────
// src/common/filters/http-exception.filter.ts
// Global exception handler — wraps NestJS HttpExceptions in Pangat error envelope
// ─────────────────────────────────────────────────────────────────────────────

import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';
import { reportServerError } from '../../platform/monitoring.service.js';
import { currentRequest } from '../request-context.js';
import { redactText, redactUrl } from '../log-redaction.js';

/**
 * PostgreSQL errors that mean "the caller sent a value the database cannot hold" (over-long text, number out of range, malformed ID or date)
 * or "somebody else just took it" (two people registering the same link or email at the same instant). They are answers for the caller, not
 * outages: a 500 here showed owners "Internal server error" for a long address and raised an incident alert. Nothing from the database
 * message is repeated to the client; it is still logged below.
 */
const DATABASE_INPUT_ERRORS: Record<string, { status: number; message: string }> = {
  '22P02': { status: HttpStatus.BAD_REQUEST, message: 'One of the values sent is not valid' },
  '22001': { status: HttpStatus.BAD_REQUEST, message: 'One of the values sent is too long' },
  '22003': { status: HttpStatus.BAD_REQUEST, message: 'One of the numbers sent is out of range' },
  '22007': { status: HttpStatus.BAD_REQUEST, message: 'One of the dates sent is not valid' },
  '22008': { status: HttpStatus.BAD_REQUEST, message: 'One of the dates sent is not valid' },
  '22009': { status: HttpStatus.BAD_REQUEST, message: 'One of the dates sent is not valid' },
  '22021': { status: HttpStatus.BAD_REQUEST, message: 'One of the values sent has characters we cannot store' },
  '22P05': { status: HttpStatus.BAD_REQUEST, message: 'One of the values sent has characters we cannot store' },
  '23505': { status: HttpStatus.CONFLICT, message: 'That already exists. Reload the page and try again.' },
};

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx    = host.switchToHttp();
    const res    = ctx.getResponse<Response>();
    const req    = ctx.getRequest<Request>();

    // Errors raised by the body parser (oversized / malformed JSON) are client errors carrying their own 4xx status
    const parserStatus = !(exception instanceof HttpException) ? (exception as any)?.status ?? (exception as any)?.statusCode : undefined;
    const clientParserError = typeof parserStatus === 'number' && parserStatus >= 400 && parserStatus < 500 && Boolean((exception as any)?.expose ?? (exception as any)?.type);
    const dbInputError = exception instanceof QueryFailedError ? DATABASE_INPUT_ERRORS[String((exception as any).code ?? (exception as any).driverError?.code)] : undefined;
    const status = clientParserError
      ? parserStatus
      : dbInputError
        ? dbInputError.status
        : exception instanceof HttpException
          ? exception.getStatus()
          : HttpStatus.INTERNAL_SERVER_ERROR;

    const exRes =
      exception instanceof HttpException ? exception.getResponse() : null;

    // Unexpected errors (database, runtime) are logged here and never echoed to the client
    if (!(exception instanceof HttpException) && !clientParserError) {
      // the URL and the message can carry credentials (tracking tokens, reset codes): mask them before they reach the process log
      this.logger.error(
        `${req.method} ${redactUrl(req.url)} -> ${redactText((exception as Error)?.message)}`,
        redactText((exception as Error)?.stack),
      );
    }

    if (status >= 500) {
      reportServerError({ method: req.method, url: redactUrl(req.originalUrl || req.url), status, error: exception as Error, userId: (req as any).user?.id, orgId: (req as any).user?.organizationId });
    }

    const messages: string[] =
      exception instanceof HttpException
        ? exRes && typeof exRes === 'object' && Array.isArray((exRes as any).message)
          ? (exRes as any).message
          : [
              exRes && typeof exRes === 'object'
                ? (exRes as any).message ?? 'Request failed'
                : String(exRes ?? 'Request failed'),
            ]
        : clientParserError
          ? [parserStatus === 413 ? 'Request body is too large' : 'Malformed request body']
          : [dbInputError?.message ?? 'Internal server error'];

    // Nest wraps JSON syntax errors as a plain 400 whose message is the raw parser text: replace it with a generic one
    if (status === 400 && messages.some((m) => /JSON|Unexpected token|Expected (property name|double-quoted|','|'\})/i.test(String(m)) && /position|line \d+ column/i.test(String(m)))) {
      messages.splice(0, messages.length, 'Malformed request body');
    }

    const code = exRes && typeof exRes === 'object' ? (exRes as any).code : undefined;

    const errorLabel =
      exRes && typeof exRes === 'object'
        ? (exRes as any).error ?? HttpStatus[status]
        : HttpStatus[status];

    res.status(status).json({
      success:    false,
      statusCode: status,
      error:      errorLabel,
      message:    messages,
      ...(code ? { code } : {}),
      // Structured, non-sensitive facts for the client (e.g. plan limit numbers); only set deliberately by our own exceptions
      ...(exRes && typeof exRes === 'object' && (exRes as any).details && typeof (exRes as any).details === 'object' ? { details: (exRes as any).details } : {}),
      // Quote this to support: it finds the exact request in the error log and audit log
      requestId:  currentRequest()?.requestId,
      path:       redactUrl(req.url),
      timestamp:  new Date().toISOString(),
    });
  }
}
