import { randomUUID } from 'crypto';
import { z } from 'zod';

import { fetchWithOutboundProxy } from '../../../outbound-proxy.js';
import { readOpenCodeCredentials } from '../../../opencode/auth.js';
import { QuotaRouteError } from '../../route-error.js';
import type { UsageLimitReset } from '../../utils/contracts.js';
import { findClaudeCredential, isClaudeConnected, readClaudeCredentialContext } from './auth.js';
import type { ClaudeCredential } from './auth.js';
import { forgetClaudeUsage } from './index.js';
import { claudeAccountMarkerOf } from '../../utils/account-marker.js';
import { CLAUDE_CODE_USER_AGENT, CLAUDE_USAGE_URL, claudeGrantToSpendOf, claudeUsagePayloadOf } from './limit-resets.js';

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const READ_TIMEOUT_MS = 10_000;
const CLAIM_TIMEOUT_MS = 25_000;
const SESSION_EXPIRED_ERROR = 'Claude session expired. Open Claude Code to sign in again.';

const profileSchema = z.object({ organization: z.object({ uuid: z.uuid() }) });
const claimSchema = z.object({
  result: z.enum(['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unavailable']),
  reason: z.string().nullish().catch(null),
});

const REFUSALS = {
  already_used: 'Anthropic says this reset was already used.',
  not_limited: 'Anthropic allows this reset only after a limit is reached.',
  cooldown: 'Anthropic is not accepting another reset yet. Try again later.',
};

const refused = (message: string) => new QuotaRouteError(409, 'RESET_REFUSED', message);
const failed = (message: string) => new QuotaRouteError(502, 'RESET_FAILED', message);

const request = (url: string, credential: ClaudeCredential, timeoutMs: number, body?: string) => fetchWithOutboundProxy(url, {
  method: body === undefined ? 'GET' : 'POST',
  redirect: 'error',
  headers: {
    Authorization: `Bearer ${credential.accessToken}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'Content-Type': 'application/json',
    'User-Agent': CLAUDE_CODE_USER_AGENT
  },
  body,
  signal: AbortSignal.timeout(timeoutMs)
});

const answered = async (response: Response, what: string) => {
  if (response.status === 401 || response.status === 403) throw failed(SESSION_EXPIRED_ERROR);
  if (response.status === 429) throw failed('Anthropic is rate limiting requests. Try again in a few minutes.');
  if (!response.ok) throw failed(`${what}: API error ${response.status}`);
  return response.json();
};

const credentialShownAs = async (account: string) => {
  const auth = await readOpenCodeCredentials();
  const context = readClaudeCredentialContext();
  const credential = isClaudeConnected(auth) && !context.error ? findClaudeCredential(auth, context) : null;
  if (!credential) throw new QuotaRouteError(400, 'NOT_CONFIGURED', 'Not configured');
  if (credential.expiresAt !== null && credential.expiresAt > 0 && credential.expiresAt <= Date.now()) throw failed(SESSION_EXPIRED_ERROR);
  if (claudeAccountMarkerOf(credential) !== account) throw refused('The Claude sign-in changed since usage was read. Refresh usage and try again.');
  return credential;
};

export const claimClaudeLimitReset = async (target: { kind: UsageLimitReset['kind']; model?: string | undefined; account: string }) => {
  const credential = await credentialShownAs(target.account);

  const usage = claudeUsagePayloadOf(await answered(await request(CLAUDE_USAGE_URL, credential, READ_TIMEOUT_MS), 'Reading the resets'));
  const grantId = claudeGrantToSpendOf(usage, target.model === undefined ? { kind: target.kind } : { kind: target.kind, model: target.model }, Date.now());
  if (grantId === null) throw refused('No reset of this kind can be used right now. Refresh usage and try again.');

  const profile = profileSchema.safeParse(await answered(await request(PROFILE_URL, credential, READ_TIMEOUT_MS), 'Reading the account'));
  if (!profile.success) throw failed('Unexpected account answer from Anthropic');

  const claimUrl = `https://api.anthropic.com/api/organizations/${profile.data.organization.uuid}/reset_rate_limits`;
  const body = JSON.stringify({ program: 'cedar_ember', grant_id: grantId, request_id: randomUUID() });
  let claim;
  try {
    claim = claimSchema.safeParse(await answered(await request(claimUrl, credential, CLAIM_TIMEOUT_MS, body), 'Using the reset'));
  } finally {
    forgetClaudeUsage();
  }
  if (!claim.success) throw failed('Unexpected answer from Anthropic. Refresh usage to see whether the reset was used.');
  if (claim.data.result === 'reset') return;
  if (claim.data.result === 'ineligible' || claim.data.result === 'unavailable') {
    throw refused(claim.data.reason ? `Anthropic refused the reset (${claim.data.reason}).` : 'Anthropic refused the reset.');
  }
  throw refused(REFUSALS[claim.data.result]);
};
