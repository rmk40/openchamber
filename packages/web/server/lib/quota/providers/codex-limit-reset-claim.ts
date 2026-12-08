import { randomUUID } from 'crypto';
import { z } from 'zod';

import { fetchWithOutboundProxy } from '../../outbound-proxy.js';
import { readOpenCodeCredentials } from '../../opencode/auth.js';
import { QuotaRouteError } from '../route-error.js';
import { readCodexCliLogin } from './codex-cli.js';
import { codexCredentialEntry } from './codex-credential.js';
import { codexAccountMarkerOf } from '../utils/account-marker.js';

interface ClaimCredential {
  accessToken: unknown;
  accountId?: unknown;
}

type ClaimHeaders = {
  Authorization: string;
  'Content-Type': string;
  'ChatGPT-Account-Id'?: string;
};

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CONSUME_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';
const READ_TIMEOUT_MS = 10_000;
const CLAIM_TIMEOUT_MS = 25_000;

const refusalSchema = z.object({ error: z.object({ type: z.literal('rejected_by_access_enforcement') }) });
const claimSchema = z.object({ code: z.enum(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed']) });

const REFUSALS = {
  nothing_to_reset: 'OpenAI says your Codex limits do not need a reset right now. No reset was used.',
  no_credit: 'OpenAI says no limit reset is available.',
  already_redeemed: 'OpenAI says this reset was already used.',
};

const failed = (message: string) => new QuotaRouteError(502, 'RESET_FAILED', message);
const unconfirmed = (what: string) => new QuotaRouteError(502, 'RESET_UNCONFIRMED', `${what} Refresh usage to see whether the reset was used.`);

const headersFor = ({ accessToken, accountId }: ClaimCredential) => {
  const headers: ClaimHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
  };
  if (accountId) headers['ChatGPT-Account-Id'] = `${accountId}`;
  return headers;
};

const readsUsage = (credential: ClaimCredential) => fetchWithOutboundProxy(USAGE_URL, {
  method: 'GET',
  redirect: 'error',
  headers: headersFor(credential),
  signal: AbortSignal.timeout(READ_TIMEOUT_MS)
});

const usageSignIn = async (stored: ClaimCredential): Promise<ClaimCredential> => {
  const response = await readsUsage(stored);
  if (response.ok) return stored;
  const cliLogin = response.status === 401 && refusalSchema.safeParse(await response.json().catch(() => null)).success
    ? readCodexCliLogin()
    : null;
  if (cliLogin && (await readsUsage(cliLogin)).ok) return cliLogin;
  throw failed(response.status === 401 ? 'OpenAI refused this sign-in. Sign in to Codex again.' : `Reading the resets: API error ${response.status}`);
};

export const claimCodexLimitReset = async (account: string) => {
  const entry = codexCredentialEntry(await readOpenCodeCredentials());
  const accessToken = entry?.access ?? entry?.token;
  if (!accessToken) throw new QuotaRouteError(400, 'NOT_CONFIGURED', 'Not configured');

  const signIn = await usageSignIn({ accessToken, accountId: entry?.accountId });
  if (codexAccountMarkerOf(signIn) !== account) {
    throw new QuotaRouteError(409, 'RESET_REFUSED', 'The Codex sign-in changed since usage was read. Refresh usage and try again.');
  }
  let response;
  try {
    response = await fetchWithOutboundProxy(CONSUME_URL, {
      method: 'POST',
      redirect: 'error',
      headers: headersFor(signIn),
      body: JSON.stringify({ redeem_request_id: randomUUID() }),
      signal: AbortSignal.timeout(CLAIM_TIMEOUT_MS)
    });
  } catch (error) {
    console.error('The Codex limit reset request got no answer:', error);
    throw unconfirmed('OpenAI did not answer.');
  }
  if (response.status >= 500) throw unconfirmed(`OpenAI answered ${response.status}.`);
  if (!response.ok) throw failed(`Using the reset: API error ${response.status}`);

  const claim = claimSchema.safeParse(await response.json().catch(() => null));
  if (!claim.success) throw unconfirmed('Unexpected answer from OpenAI.');
  if (claim.data.code !== 'reset') throw new QuotaRouteError(409, 'RESET_REFUSED', REFUSALS[claim.data.code]);
};
