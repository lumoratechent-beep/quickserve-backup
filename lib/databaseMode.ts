// Project IDs are public identifiers. Each Vercel project has its own production target.
const UAT_PROJECT = 'prj_YpDZxlUtfhdYighfcS42DjXBRQR5';
const LIVE_PROJECT = 'prj_2ue6xYKuNhZ0utl9GtOD7yUvk8aB';

export function useTestTables(env: Record<string, string | undefined>): boolean {
  const sandbox = env.TOYYIBPAY_ENV === 'sandbox';
  const uat = env.VERCEL_PROJECT_ID === UAT_PROJECT || env.VERCEL_GIT_COMMIT_REF === 'uat';
  if (env.VERCEL_PROJECT_ID === LIVE_PROJECT && (sandbox || uat)) {
    throw new Error('UAT is disabled on the live QuickServe project.');
  }
  if (uat && env.TOYYIBPAY_ENV === 'live') throw new Error('Live payments are disabled on UAT.');
  if (env.VERCEL && !env.VERCEL_PROJECT_ID && !env.VERCEL_GIT_COMMIT_REF && !env.TOYYIBPAY_ENV) {
    throw new Error('Missing QuickServe deployment configuration.');
  }
  // Local servers and builds without an explicit live setting default to test data.
  const local = !env.VERCEL && !env.VERCEL_PROJECT_ID && !env.VERCEL_ENV;
  return uat || sandbox || (local && !env.TOYYIBPAY_ENV);
}
