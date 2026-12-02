import { setTimeout as sleep } from "node:timers/promises";
// Pi maps this specifier to its own copy, so usage is priced by the same code as Pi's built-in models.
import { calculateCost, getIdentityHeaders } from "@earendil-works/pi-ai";

/** @import { ClassifierAnswer, ClassifierApi, ClassifierContext, ClassifierFunction, ClassifierModel, ClassifierOptions, ClassifierResult, Usage } from "@earendil-works/pi-ai" */

const LABEL = "SubQ Decisions API";
const MAX_ERROR_BODY_CHARS = 2000;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {string} text
 * @returns {unknown} The parsed JSON, or undefined when the text is not JSON.
 */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function finite(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${LABEL} returned an invalid ${field}`);
  return value;
}

/**
 * The reason a request failed. Decisions errors are `{ detail: { error_type, message } }`.
 * @param {string} text
 * @returns {string}
 */
function errorDetail(text) {
  const body = parseJson(text);
  const detail = isRecord(body) && isRecord(body.detail) ? body.detail : undefined;
  if (typeof detail?.message === "string") {
    return typeof detail.error_type === "string" ? `${detail.error_type}: ${detail.message}` : detail.message;
  }
  // Something other than the API answered, such as a gateway: report what it sent.
  return text.trim().slice(0, MAX_ERROR_BODY_CHARS) || "no response body";
}

/**
 * Posts one decision request and returns the parsed response body, or undefined when it is not JSON.
 * Retries 429 and 5xx responses with backoff, as SubQ recommends. Every other failure is final.
 * @param {ClassifierModel<ClassifierApi>} model
 * @param {unknown} payload
 * @param {ClassifierOptions} options
 * @returns {Promise<unknown>}
 */
async function post(model, payload, options) {
  const body = JSON.stringify((await options.onPayload?.(payload, model)) ?? payload);
  const headers = new Headers();
  // Later sources win, and a null value removes a header set by an earlier one.
  for (const source of [
    getIdentityHeaders(model, options.identity),
    { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
    model.headers,
    options.headers,
  ]) {
    for (const [name, value] of Object.entries(source ?? {})) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
  }
  const url = `${model.baseUrl.replace(/\/+$/, "")}/systemone`;
  const request = options.fetch ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? 2;
  for (let attempt = 0; ; attempt++) {
    // A fresh timeout for each attempt.
    const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
    let response;
    let text;
    try {
      response = await request(url, { method: "POST", headers, body, signal });
      // Reported before the body is read, so a body that fails to arrive still reports its status.
      await options.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
      text = await response.text();
    } catch (error) {
      if (timeout?.aborted && !options.signal?.aborted) {
        throw new Error(`${LABEL} request timed out after ${options.timeoutMs}ms`, { cause: error });
      }
      throw error;
    }
    if (response.ok) return parseJson(text);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= maxRetries) {
      throw new Error(`${LABEL} error (${response.status}): ${errorDetail(text)}`);
    }
    // SubQ sends no Retry-After header, so wait about 0.5s, 1s, 2s, ... up to 8s, less up to 25% jitter.
    await sleep(Math.min(500 * 2 ** attempt, 8000) * (1 - Math.random() * 0.25), undefined, {
      signal: options.signal,
    });
  }
}

/**
 * Pi's answers for the questions that were asked. SubQ calls the yes/no type `noul`; Pi calls it `bool`.
 * @param {unknown} answers
 * @param {ClassifierContext} context
 * @returns {Record<string, ClassifierAnswer>}
 */
function parseAnswers(answers, context) {
  if (!isRecord(answers)) throw new Error(`${LABEL} returned an unexpected response`);
  /** @type {Record<string, ClassifierAnswer>} */
  const parsed = {};
  for (const [id, question] of Object.entries(context.questions)) {
    const answer = answers[id];
    if (!isRecord(answer)) throw new Error(`${LABEL} did not return an answer for ${id}`);
    if (answer.type !== (question.type === "bool" ? "noul" : question.type)) {
      throw new Error(`${LABEL} did not return a ${question.type} answer for ${id}`);
    }
    if (question.type === "bool") {
      parsed[id] = { type: "bool", probability: finite(answer.noul, `probability for ${id}`) };
    } else if (question.type === "score") {
      parsed[id] = {
        type: "score",
        score: finite(answer.score, `score for ${id}`),
        confidence: finite(answer.confidence, `confidence for ${id}`),
      };
    } else {
      if (typeof answer.choice !== "string" || !isRecord(answer.probabilities)) {
        throw new Error(`${LABEL} did not return a choice answer for ${id}`);
      }
      parsed[id] = {
        type: "choice",
        choice: answer.choice,
        probabilities: Object.fromEntries(
          Object.entries(answer.probabilities).map(([option, probability]) => [
            option,
            finite(probability, `probability for ${id}.${option}`),
          ]),
        ),
        confidence: finite(answer.confidence, `confidence for ${id}`),
      };
    }
  }
  return parsed;
}

/**
 * Usage from `{ input_tokens, output_tokens }`, priced at the model's rates. Decisions bill input tokens only.
 * @param {unknown} value
 * @param {ClassifierModel<ClassifierApi>} model
 * @returns {Usage | undefined} Undefined when the response reports no token counts.
 */
function parseUsage(value, model) {
  if (!isRecord(value) || (value.input_tokens === undefined && value.output_tokens === undefined)) return undefined;
  /** @param {unknown} tokens */
  const count = (tokens) => (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? tokens : 0);
  const input = count(value.input_tokens);
  const output = count(value.output_tokens);
  /** @type {Usage} */
  const usage = {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

/**
 * Answers typed questions about a state with SubQ's Decisions API (`POST /v1/systemone`).
 * Never throws: a failure comes back as an error or aborted result, like Pi's built-in decision models.
 * @type {ClassifierFunction}
 */
export const classify = async (model, context, options = {}) => {
  /** @type {ClassifierResult} */
  const result = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    answers: {},
    stopReason: "stop",
    timestamp: Date.now(),
  };
  try {
    if (!options.apiKey) throw new Error(`No API key for provider: ${model.provider}`);
    const body = await post(
      model,
      {
        model: model.id,
        state: context.state,
        questions: Object.fromEntries(
          Object.entries(context.questions).map(([id, question]) => [
            id,
            question.type === "bool" ? { ...question, type: "noul" } : question,
          ]),
        ),
        // SubQ takes raw base64 next to its media type, and rejects data URLs.
        ...(context.images?.length && {
          images: context.images.map((image) => ({ mediaType: image.mimeType, base64: image.data })),
        }),
      },
      options,
    );
    if (!isRecord(body)) throw new Error(`${LABEL} returned an unexpected response`);
    // Set before parsing answers: a request with malformed answers was still billed.
    const usage = parseUsage(body.usage, model);
    if (usage) result.usage = usage;
    result.answers = parseAnswers(body.answers, context);
  } catch (error) {
    result.stopReason = options.signal?.aborted ? "aborted" : "error";
    // fetch reports a failed connection as a TypeError that says only "fetch failed"; the reason is its cause.
    result.errorMessage =
      error instanceof TypeError && error.cause instanceof Error
        ? `${error.message}: ${error.cause.message}`
        : error instanceof Error
          ? error.message
          : String(error);
  }
  return result;
};
