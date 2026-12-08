import { z } from 'zod';
import type { ProviderResult, QuotaProviderId, UsageLimitReset } from '@/types';
import { runtimeFetch } from '@/lib/runtime-fetch';

const windowSchema = z.object({
  usedPercent: z.number().nullable(),
  remainingPercent: z.number().nullable(),
  windowSeconds: z.number().nullable(),
  resetAfterSeconds: z.number().nullable(),
  resetAt: z.number().nullable(),
  resetAtFormatted: z.string().nullable(),
  resetAfterFormatted: z.string().nullable(),
  valueLabel: z.string().nullable().optional(),
  value: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('requests'), count: z.number().finite().nonnegative() }),
    z.object({ kind: z.literal('spend'), spent: z.number().finite().nonnegative().nullable(), limit: z.number().finite().positive().nullable() }),
  ]).optional(),
  creditsUsed: z.number().finite().nonnegative().optional(),
  credits: z.object({ used: z.number().finite().nonnegative(), limit: z.number().finite().positive(), remaining: z.number().finite().nonnegative().optional() }).optional(),
  giftReset: z.object({ recordId: z.number(), expireAt: z.number(), grantType: z.string().optional() }).nullable().optional(),
});
const windowsSchema = z.record(z.string(), windowSchema);
const consoleBudgetsSchema = z.object({
  workspace: z.string().nullable(),
  budgets: z.array(z.object({
    id: z.string(),
    limit: z.number(),
    spent: z.number(),
    usedPercent: z.number(),
    reached: z.boolean(),
    resetsAt: z.number(),
    sharing: z.enum(['you', 'everyone', 'group']),
    perModel: z.boolean(),
    kind: z.enum(['all', 'vendors', 'price', 'models', 'each']),
    vendors: z.array(z.string()),
    models: z.array(z.string()),
    inputPriceAtLeast: z.number().nullable(),
  })),
});

const limitResetsSchema = z.array(z.object({
  kind: z.enum(['session', 'weekly', 'model', 'general']),
  model: z.string().optional(),
  count: z.number().int().positive(),
  expiresAt: z.number().nullable(),
  spendable: z.boolean().optional(),
})).optional().catch(undefined);

export type QuotaGiftResetType = 'FIVE_HOUR' | 'WEEK';

const PROVIDER_LIST_TIMEOUT_MS = 10_000;

export const fetchConfiguredQuotaProviders = async (timeoutMs = PROVIDER_LIST_TIMEOUT_MS): Promise<ReadonlySet<string> | null> => {
  const controller = new AbortController();
  const read = async () => {
    const response = await runtimeFetch('/api/quota/providers', { signal: controller.signal });
    if (!response.ok) return null;
    return new Set(z.object({ providers: z.array(z.string()) }).parse(await response.json()).providers);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([read().catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
};

export const fetchQuota = async (
  providerId: QuotaProviderId,
  { signal, timeoutMs = 30_000 }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ProviderResult> => {
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException('The operation was aborted.', 'AbortError'));
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Quota request timed out', 'TimeoutError')), timeoutMs);
  let rejectAborted: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = () => reject(controller.signal.reason);
    if (controller.signal.aborted) rejectAborted();
    else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  });
  const readResult = async () => {
    controller.signal.throwIfAborted();
    const response = await runtimeFetch(`/api/quota/${encodeURIComponent(providerId)}`, { signal: controller.signal });
    const payload = await response.json();
    if (!response.ok) {
      const failure = z.object({ error: z.string() }).safeParse(payload);
      throw new Error(failure.success ? failure.data.error : `Failed to fetch quota (${response.status})`);
    }
    return z.object({
      providerId: z.literal(providerId),
      providerName: z.string(),
      ok: z.boolean(),
      configured: z.boolean(),
      error: z.string().optional(),
      planLabel: z.string().nullable().optional(),
      accountLabel: z.string().nullable().optional(),
      selection: z.string().optional(),
      usage: z.object({
        windows: windowsSchema,
        models: z.record(z.string(), z.object({ windows: windowsSchema })).optional(),
        limitResets: limitResetsSchema,
        limitResetAccount: z.string().optional().catch(undefined),
        consoleBudgets: consoleBudgetsSchema.optional(),
      }).nullable(),
      fetchedAt: z.number(),
    }).parse(payload);
  };
  try {
    return await Promise.race([readResult(), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectAborted);
  }
};

export class QuotaActionError extends Error {
  declare status: number;
  declare code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'QuotaActionError';
    this.status = status;
    this.code = code;
  }
}

type QuotaActionBody =
  | { recordId: number; resetType: QuotaGiftResetType; grantType: string | undefined }
  | (Pick<UsageLimitReset, 'kind' | 'model'> & { account: string });

const postQuotaAction = async (
  path: string,
  body: QuotaActionBody,
  errors: { timedOut: string; failed: string },
  { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number },
): Promise<void> => {
  const controller = new AbortController();
  const abort = () => controller.abort(new DOMException('The operation was aborted.', 'AbortError'));
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException(errors.timedOut, 'TimeoutError')), timeoutMs);
  let rejectAborted: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = () => reject(controller.signal.reason);
    if (controller.signal.aborted) rejectAborted();
    else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  });
  const readResult = async () => {
    controller.signal.throwIfAborted();
    const response = await runtimeFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const failure = z.object({ error: z.string(), code: z.string().optional() }).safeParse(await response.json().catch(() => null));
      throw new QuotaActionError(failure.success ? failure.data.error : `${errors.failed} (${response.status})`, response.status, failure.data?.code);
    }
    await response.json();
  };
  try {
    await Promise.race([readResult(), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectAborted);
  }
};

export const activateGiftReset = (
  providerId: QuotaProviderId,
  recordId: number,
  resetType: QuotaGiftResetType,
  grantType?: string,
  { signal, timeoutMs = 30_000 }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> => postQuotaAction(
  `/api/quota/${encodeURIComponent(providerId)}/gift-reset/use`,
  { recordId, resetType, grantType },
  { timedOut: 'Gift reset request timed out', failed: 'Failed to activate gift reset' },
  { signal, timeoutMs },
);

export const spendLimitReset = (providerId: QuotaProviderId, reset: Pick<UsageLimitReset, 'kind' | 'model'>, account: string): Promise<void> => postQuotaAction(
  `/api/quota/${encodeURIComponent(providerId)}/limit-reset/use`,
  { kind: reset.kind, model: reset.model, account },
  { timedOut: 'The request timed out. Refresh usage to see whether the reset was used.', failed: 'Failed to use the limit reset' },
  { timeoutMs: 60_000 },
);
