import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'edge:public';
export const IS_INTERNAL = 'edge:internal';
/** No edge session needed. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Regional APIs only, authenticated by the internal token. */
export const Internal = () => SetMetadata(IS_INTERNAL, true);
