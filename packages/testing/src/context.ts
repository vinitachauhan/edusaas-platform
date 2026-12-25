declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
  }
}

export const LOCAL_ROLE_PASSWORDS = {
  edusaas_owner: 'owner_local_pw',
  edusaas_app: 'app_local_pw',
  edusaas_auth: 'auth_local_pw',
  edusaas_edge: 'edge_local_pw',
  edusaas_control: 'control_local_pw',
} as const;

export type LocalRole = keyof typeof LOCAL_ROLE_PASSWORDS;
