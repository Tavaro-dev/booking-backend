import { BadRequestException, Injectable, NotFoundException, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';

/** Postgres can't hold the NUL character, so nothing with one exists there, and saving one would be an error of ours. */
@Injectable()
export class NoNulPipe implements PipeTransform {
  transform(value: unknown, { type }: ArgumentMetadata) {
    if (type === 'param' && typeof value === 'string' && value.includes('\0')) {
      throw new NotFoundException('Not found');
    }
    if ((type === 'body' || type === 'query') && value && JSON.stringify(value).includes('\\u0000')) {
      throw new BadRequestException("Some of the text has a character we can't save. Please type it again.");
    }
    return value;
  }
}
