export const runtime = 'nodejs';
// Redemption is POST-only: the PKCE verifier travels in the request body,
// never in a URL. No GET handler is exported, so navigations to this path
// are refused (405) instead of exchanging anything.
export { desktopCallback as POST } from '@/lib/auth/desktop.server';
