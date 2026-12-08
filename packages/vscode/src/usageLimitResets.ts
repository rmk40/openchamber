import { CLAUDE_CODE_USER_AGENT, CLAUDE_USAGE_URL, claudeLimitResetsOf, warnWhenClaudeRefusesClientVersion, type ClaudeLimitResetFields } from '../../web/server/lib/quota/providers/claude/limit-resets.js';
import { codexLimitResetsOf, type CodexLimitResetFields } from '../../web/server/lib/quota/providers/codex-limit-resets.js';
import type { UsageLimitReset } from '../../web/server/lib/quota/utils/contracts.js';
import { requestCodexResetCredits, requestUsageWithDeadline, type UsageResponse } from './usageRequest';

export type { ClaudeLimitResetFields, UsageLimitReset };

type UsageWithLimitResets = { limitResets?: UsageLimitReset[] };

type CodexLogin = { accessToken: string; accountId: string | null | undefined };

export const requestClaudeUsage = (accessToken: string): Promise<UsageResponse> => requestUsageWithDeadline(CLAUDE_USAGE_URL, {
  method: 'GET',
  redirect: 'error',
  headers: {
    Authorization: `Bearer ${accessToken}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'User-Agent': CLAUDE_CODE_USER_AGENT,
  },
});

export const withClaudeLimitResets = <Usage extends UsageWithLimitResets>(usage: Usage, payload: ClaudeLimitResetFields): Usage => {
  warnWhenClaudeRefusesClientVersion(payload);
  const limitResets = claudeLimitResetsOf(payload, Date.now());
  return limitResets.length > 0 ? { ...usage, limitResets } : usage;
};

// SAFETY: codexLimitResetsOf reads every field of the list through toTimestamp and a status comparison, so another shape yields no date rather than a wrong one.
const codexResetCreditsOf = (response: UsageResponse) => response.json() as Promise<CodexLimitResetFields | null>;

const readCodexResetCredits = async ({ accessToken, accountId }: CodexLogin) => {
  const response = await requestCodexResetCredits(accessToken, accountId);
  return response.ok ? codexResetCreditsOf(response) : null;
};

export const withCodexLimitResets = async <Usage extends UsageWithLimitResets>(usage: Usage, payload: CodexLimitResetFields | null, login: CodexLogin): Promise<Usage> => {
  const limitResets = await codexLimitResetsOf(payload, () => readCodexResetCredits(login));
  return limitResets.length > 0 ? { ...usage, limitResets } : usage;
};
