import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { StaffRequest, StaffContext } from './staff.guard';

export const IS_PUBLIC = 'cp:public';
export const IS_INTERNAL = 'cp:internal';
export const ENROLLMENT_OK = 'cp:enrollment';
export const PERMISSIONS = 'cp:permissions';

/** No staff session needed. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Regional APIs only, authenticated by the control plane service token. */
export const Internal = () => SetMetadata(IS_INTERNAL, true);
/**
 * Reachable before the staff member has a second factor: setting one up,
 * reading their own profile, signing out. Everything else needs MFA.
 */
export const EnrollmentAllowed = () => SetMetadata(ENROLLMENT_OK, true);
/** Needs at least one of these platform permissions. */
export const RequirePlatform = (...keys: string[]) => SetMetadata(PERMISSIONS, keys);

export const Staff = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): StaffContext =>
    ctx.switchToHttp().getRequest<StaffRequest>().staff!,
);
