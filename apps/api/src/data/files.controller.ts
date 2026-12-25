import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { LocalStorage, StorageNotFound } from '@edusaas/storage';
import { Public } from '../authz/decorators';
import { AppError, notFound } from '../common/errors';
import { type ObjectStorage, STORAGE } from '../infra/storage';

/**
 * Downloads for the local storage driver (development and tests). The signed query
 * string is the capability: key, expiry and file name are all covered by the HMAC.
 * With S3 the signed URL points at S3 and this route is not used.
 */
@Public()
@Controller('v1/files')
export class FilesController {
  constructor(@Inject(STORAGE) private readonly storage: ObjectStorage) {}

  @Get('*path')
  async get(
    @Req() req: Request,
    @Query() q: { exp?: string; name?: string; sig?: string },
    @Res() res: Response,
  ) {
    if (!(this.storage instanceof LocalStorage)) throw notFound('File');
    const key = decodeURIComponent(req.path.replace(/^\/v1\/files\//, ''));
    const name = this.storage.verify(key, q);
    if (!name)
      throw new AppError(403, 'invalid_link', 'This download link is invalid or has expired');
    let stream;
    try {
      stream = await this.storage.get(key);
    } catch (e) {
      if (e instanceof StorageNotFound) throw notFound('File');
      throw e;
    }
    res.setHeader(
      'content-type',
      name.endsWith('.zip') ? 'application/zip' : 'application/octet-stream',
    );
    res.setHeader('content-disposition', `attachment; filename="${name.replace(/"/g, '')}"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    stream.pipe(res);
  }
}
