import { BadRequestException } from '@nestjs/common';

/** A date typed into a filter or a URL: undefined when absent, a clear 400 when it is not a date (never an Invalid Date that fails later as a 500). */
export function dateParam(value: string | undefined, name: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`"${name}" is not a valid date`);
  return date;
}
