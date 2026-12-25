import type { NextConfig } from 'next';

/**
 * Exported as static pages (ADR 0015 section 13): S3 behind CloudFront in production,
 * `eds-site-serve` locally. Response headers are therefore not set here but by the CDN
 * (infra/terraform/modules/control-plane) and the local server (@edusaas/static-site),
 * and each page carries its script policy as a <meta> added after the build
 * (`eds-site-csp`, docs/security/findings.md F-03).
 */
const config: NextConfig = {
  output: 'export',
  reactStrictMode: true,
};

export default config;
