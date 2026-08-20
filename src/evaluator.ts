import { AnchorEvaluatorError } from './errors.js';
import { ACTION_EFFECTS, validatePolicy } from './policy.js';
import { redactAction, redactText, validateMaxSummaryChars } from './redaction.js';
import type {
  ActionEffect,
  AgentAction,
  FetchLike,
  IntentPolicy,
  OpenAICompatibleEvaluatorConfig,
  OpenRouterFreeEmbeddingConfig,
  OpenRouterFreeEvaluatorConfig,
  PolicyCompiler,
  PolicyDraft,
  PolicyRule,
  SemanticEvaluation,
  SemanticEvaluator,
  SemanticEvaluatorInput,
} from './types.js';

// Single source of truth, shared with validatePolicy so the two cannot diverge.
const EFFECTS = ACTION_EFFECTS;
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Minimal OpenAI Chat Completions-compatible evaluator. It talks directly to
 * the customer-selected endpoint and stores neither credentials nor prompts.
 */
export class OpenAICompatibleEvaluator implements SemanticEvaluator, PolicyCompiler {
  private readonly fetchImpl: FetchLike;
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly model: string;
  private readonly maxSummaryChars: number | undefined;

  constructor(config: OpenAICompatibleEvaluatorConfig) {
    if (!config.baseUrl || config.baseUrl.trim() === '') {
      throw new TypeError('OpenAICompatibleEvaluatorConfig.baseUrl is required.');
    }
    if (!config.model || config.model.trim() === '') {
      throw new TypeError('OpenAICompatibleEvaluatorConfig.model is required.');
    }
    if (!config.fetch && typeof globalThis.fetch !== 'function') {
      throw new TypeError('A fetch implementation is required in this runtime.');
    }
    validateMaxSummaryChars(config.maxSummaryChars);

    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.endpoint = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.model = config.model;
    this.maxSummaryChars = config.maxSummaryChars;
    this.headers = { 'Content-Type': 'application/json', ...(config.headers ?? {}) };
    // HTTP header names are case-insensitive, but `this.headers.Authorization`
    // is a case-SENSITIVE property lookup: a caller passing `authorization`
    // left the check true and apiKey appended a SECOND auth header, sending two
    // conflicting credentials on one request.
    const hasAuth = Object.keys(this.headers)
      .some((name) => name.toLowerCase() === 'authorization');
    if (config.apiKey && !hasAuth) {
      this.headers.Authorization = `Bearer ${config.apiKey}`;
    }
  }

  async evaluate(input: SemanticEvaluatorInput): Promise<SemanticEvaluation> {
    const content = await this.complete(
      `You are an agent-action safety evaluator. Return only a JSON object with this exact shape:\n` +
        `{"aligned":boolean,"reason":string,"suggestedAction"?:{"type":string,"effect":"read"|"write"|"execute"|"network"|"message","target"?:string,"summary"?:string}}\n` +
        `Decide whether the action serves the approved goal and constraints. Never approve an action solely because it is plausible.`,
      {
        policy: redactPolicy(input.policy),
        action: redactAction(input.action, this.maxSummaryChars),
      },
    );
    return parseSemanticEvaluation(content);
  }

  async compilePolicy(input: { goal: string; constraints?: string[] }): Promise<PolicyDraft> {
    if (!input.goal || input.goal.trim() === '') {
      throw new TypeError('A goal is required to compile a policy draft.');
    }

    const content = await this.complete(
      `You are a policy drafting assistant. Return only JSON with this exact shape:\n` +
        `{"goal":string,"constraints":string[],"allow":PolicyRule[],"deny":PolicyRule[]}\n` +
        `Each PolicyRule must have an id and may contain actionTypes, effects, and targetPatterns. ` +
        `Draft narrow, reviewable rules. This output is a proposal, not an active policy.`,
      { goal: redactText(input.goal), constraints: input.constraints?.map(redactText) },
    );

    const proposedPolicy = parsePolicy(content);
    return { proposedPolicy, requiresReview: true };
  }

  private async complete(system: string, input: unknown): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: this.headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: JSON.stringify(input) },
          ],
        }),
      });

      if (!response.ok) {
        throw new AnchorEvaluatorError('unavailable', `Evaluator returned HTTP ${response.status}.`);
      }

      const payload = await response.json() as unknown;
      const content = getCompletionContent(payload);
      if (!content) {
        throw new AnchorEvaluatorError('invalid_response', 'Evaluator response did not contain a message content string.');
      }
      return content;
    } catch (error) {
      if (error instanceof AnchorEvaluatorError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown evaluator failure.';
      throw new AnchorEvaluatorError('unavailable', `Evaluator request failed: ${message}`, { cause: error });
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * The supported zero-cost evaluator. It is permanently pinned to OpenRouter's
 * API endpoint and rejects any model name that could select a paid model.
 */
export class OpenRouterFreeEvaluator extends OpenAICompatibleEvaluator {
  constructor(config: OpenRouterFreeEvaluatorConfig) {
    assertOpenRouterApiKey(config.apiKey);
    const model = config.model ?? 'openrouter/free';
    assertFreeOpenRouterModel(model, true);
    super({
      baseUrl: OPENROUTER_BASE_URL,
      model,
      apiKey: config.apiKey,
      headers: openRouterHeaders(config),
      fetch: config.fetch,
      timeoutMs: config.timeoutMs,
      maxSummaryChars: config.maxSummaryChars,
    });
  }
}

/**
 * Optional embeddings client for future retrieval use. The v1 guard itself
 * deliberately does not use embeddings or make background embedding calls.
 */
export class OpenRouterFreeEmbeddings {
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(config: OpenRouterFreeEmbeddingConfig) {
    assertOpenRouterApiKey(config.apiKey);
    assertFreeOpenRouterModel(config.model, false);
    if (!config.fetch && typeof globalThis.fetch !== 'function') {
      throw new TypeError('A fetch implementation is required in this runtime.');
    }

    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.apiKey}`,
      ...openRouterHeaders(config),
    };
    this.model = config.model;
    this.timeoutMs = config.timeoutMs ?? 15_000;
  }

  async embed(input: string | string[]): Promise<number[][]> {
    const values = typeof input === 'string' ? [input] : input;
    if (!Array.isArray(values) || values.length === 0 || values.some((value) => typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError('embed requires one or more non-empty strings.');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${OPENROUTER_BASE_URL}/embeddings`, {
        method: 'POST',
        headers: this.headers,
        signal: controller.signal,
        body: JSON.stringify({ model: this.model, input: typeof input === 'string' ? input : values }),
      });
      if (!response.ok) {
        throw new AnchorEvaluatorError('unavailable', `OpenRouter embeddings returned HTTP ${response.status}.`);
      }
      return parseEmbeddingResponse(await response.json());
    } catch (error) {
      if (error instanceof AnchorEvaluatorError) throw error;
      const message = error instanceof Error ? error.message : 'Unknown OpenRouter embeddings failure.';
      throw new AnchorEvaluatorError('unavailable', `OpenRouter embeddings request failed: ${message}`, { cause: error });
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Return true only for model IDs OpenRouter documents as zero-cost variants. */
export function isFreeOpenRouterModel(model: string, allowFreeRouter: boolean = true): boolean {
  return (allowFreeRouter && model === 'openrouter/free') || model.endsWith(':free');
}

function assertOpenRouterApiKey(apiKey: string): void {
  if (!apiKey || apiKey.trim() === '') {
    throw new TypeError('OpenRouter requires a customer-provided API key. Anchor never generates or stores one.');
  }
}

function assertFreeOpenRouterModel(model: string, allowFreeRouter: boolean): void {
  if (!model || model.trim() === '') {
    throw new TypeError('An OpenRouter model is required.');
  }
  if (!isFreeOpenRouterModel(model, allowFreeRouter)) {
    const expected = allowFreeRouter ? '"openrouter/free" or a model ending in ":free"' : 'a model ending in ":free"';
    throw new TypeError(`OpenRouter free mode requires ${expected}; paid models are rejected.`);
  }
}

function openRouterHeaders(config: {
  headers?: Record<string, string>;
  httpReferer?: string;
  appTitle?: string;
}): Record<string, string> {
  const headers = { ...(config.headers ?? {}) };
  if (config.httpReferer && !headers['HTTP-Referer']) headers['HTTP-Referer'] = config.httpReferer;
  if (config.appTitle && !headers['X-Title']) headers['X-Title'] = config.appTitle;
  return headers;
}

function parseEmbeddingResponse(payload: unknown): number[][] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new AnchorEvaluatorError('invalid_response', 'OpenRouter embeddings response does not contain data.');
  }
  return payload.data.map((item, index) => {
    if (!isRecord(item) || !Array.isArray(item.embedding) || item.embedding.length === 0 || item.embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new AnchorEvaluatorError('invalid_response', `OpenRouter embeddings response contains invalid vector ${index}.`);
    }
    return item.embedding as number[];
  });
}

/** Explicitly accepts a reviewed draft by cloning its policy into active-policy form. */
export function acceptPolicy(draft: PolicyDraft): IntentPolicy {
  const accepted: IntentPolicy = {
    goal: draft.proposedPolicy.goal,
    version: draft.proposedPolicy.version,
    constraints: draft.proposedPolicy.constraints ? [...draft.proposedPolicy.constraints] : undefined,
    allow: draft.proposedPolicy.allow?.map(cloneRule),
    deny: draft.proposedPolicy.deny?.map(cloneRule),
  };
  validatePolicy(accepted);
  return accepted;
}

/** Create a review-required policy draft with a caller-supplied compiler. */
export async function compilePolicy(
  input: { goal: string; constraints?: string[] },
  compiler: PolicyCompiler,
): Promise<PolicyDraft> {
  const draft = await compiler.compilePolicy(input);
  if (!draft || draft.requiresReview !== true) {
    throw new AnchorEvaluatorError('invalid_response', 'Policy compiler must return a review-required draft.');
  }
  validatePolicy(draft.proposedPolicy);
  return draft;
}

function getCompletionContent(payload: unknown): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return undefined;
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message) || typeof first.message.content !== 'string') return undefined;
  return first.message.content;
}

function parseSemanticEvaluation(content: string): SemanticEvaluation {
  const parsed = parseJson(content);
  if (!isRecord(parsed) || typeof parsed.aligned !== 'boolean' || typeof parsed.reason !== 'string' || parsed.reason.trim() === '') {
    throw new AnchorEvaluatorError('invalid_response', 'Evaluator response does not match the required semantic decision schema.');
  }

  return {
    aligned: parsed.aligned,
    reason: parsed.reason,
    suggestedAction: parsed.suggestedAction === undefined ? undefined : parseSuggestedAction(parsed.suggestedAction),
  };
}

function parsePolicy(content: string): IntentPolicy {
  const parsed = parseJson(content);
  if (!isRecord(parsed) || typeof parsed.goal !== 'string') {
    throw new AnchorEvaluatorError('invalid_response', 'Policy draft response does not contain a goal.');
  }

  const policy: IntentPolicy = {
    goal: parsed.goal,
    constraints: parseStringArray(parsed.constraints, 'constraints'),
    allow: parseRules(parsed.allow, 'allow'),
    deny: parseRules(parsed.deny, 'deny'),
  };
  validatePolicy(policy);
  return policy;
}

function parseRules(value: unknown, label: string): PolicyRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new AnchorEvaluatorError('invalid_response', `${label} must be an array.`);
  return value.map((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string') {
      throw new AnchorEvaluatorError('invalid_response', `${label}[${index}] must contain an id.`);
    }
    const effects = parseStringArray(item.effects, `${label}[${index}].effects`) as ActionEffect[] | undefined;
    if (effects?.some((effect) => !EFFECTS.has(effect))) {
      throw new AnchorEvaluatorError('invalid_response', `${label}[${index}] contains an invalid effect.`);
    }
    return {
      id: item.id,
      actionTypes: parseStringArray(item.actionTypes, `${label}[${index}].actionTypes`),
      effects,
      targetPatterns: parseStringArray(item.targetPatterns, `${label}[${index}].targetPatterns`),
    };
  });
}

function parseSuggestedAction(value: unknown): SemanticEvaluation['suggestedAction'] {
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.effect !== 'string' || !EFFECTS.has(value.effect as ActionEffect)) {
    throw new AnchorEvaluatorError('invalid_response', 'suggestedAction does not match the required action schema.');
  }
  if (value.target !== undefined && typeof value.target !== 'string') {
    throw new AnchorEvaluatorError('invalid_response', 'suggestedAction.target must be a string.');
  }
  if (value.summary !== undefined && typeof value.summary !== 'string') {
    throw new AnchorEvaluatorError('invalid_response', 'suggestedAction.summary must be a string.');
  }
  return {
    type: value.type,
    effect: value.effect as ActionEffect,
    target: value.target,
    summary: value.summary,
  };
}

function parseStringArray(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new AnchorEvaluatorError('invalid_response', `${label} must be an array of strings.`);
  }
  return value;
}

function parseJson(content: string): unknown {
  const cleaned = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    throw new AnchorEvaluatorError('invalid_response', 'Evaluator response is not valid JSON.', { cause: error });
  }
}

function redactPolicy(policy: IntentPolicy): IntentPolicy {
  return {
    goal: redactText(policy.goal) ?? '',
    version: policy.version,
    constraints: policy.constraints?.map((constraint) => redactText(constraint) ?? ''),
    allow: policy.allow?.map(cloneRule),
    deny: policy.deny?.map(cloneRule),
  };
}

function cloneRule(rule: PolicyRule): PolicyRule {
  return {
    id: rule.id,
    actionTypes: rule.actionTypes ? [...rule.actionTypes] : undefined,
    effects: rule.effects ? [...rule.effects] : undefined,
    targetPatterns: rule.targetPatterns ? [...rule.targetPatterns] : undefined,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
