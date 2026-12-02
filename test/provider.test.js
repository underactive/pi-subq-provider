import test from "node:test";
import assert from "node:assert/strict";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  isContextOverflow,
  isRetryableAssistantError,
  normalizeContext,
} from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import subq from "../index.js";
import { classify } from "../decisions.js";

function load() {
  const registration = { handlers: {} };
  subq({
    registerProvider(name, config) {
      assert.equal(name, "subq");
      registration.config = config;
    },
    on(event, handler) {
      registration.handlers[event] = handler;
    },
  });
  return registration;
}

const { config } = load();
// The model Pi's provider composer builds from a definition.
const compose = (id) => {
  const definition = config.models.find((model) => model.id === id);
  return { ...definition, api: definition.api ?? config.api, provider: "subq", baseUrl: config.baseUrl };
};
const savant = compose("subq-savant-1.4");
const snap = compose("subq-snap-1.2");
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const user = (content) => ({ role: "user", content, timestamp: Date.now() });

// Savant. Pi streams a model that has no custom stream with the implementation registered for its API.
const { streamSimple } = getApiProvider("openai-completions");
const delta = (fields, finish_reason = null) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  model: "subq-savant-1.4",
  choices: [{ index: 0, delta: fields, finish_reason }],
});
const usage = {
  id: "chatcmpl-1",
  choices: [],
  usage: {
    prompt_tokens: 1000,
    completion_tokens: 200,
    total_tokens: 1200,
    prompt_tokens_details: { cached_tokens: 400 },
    completion_tokens_details: { reasoning_tokens: 150 },
  },
};
const answer = [delta({ content: "Hi" }, "stop"), usage];
const sse = (events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
const readTool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

// Streams one Savant response. `respond` is the stream's events, or a function that returns the response.
async function chat(respond, { model = savant, context = { messages: [user("Hello")] }, ...options } = {}) {
  let request;
  const stream = streamSimple(model, normalizeContext(context), {
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async (url, init) => {
      request = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return typeof respond === "function" ? respond() : new Response(sse(respond));
    },
    ...options,
  });
  return { result: await stream.result(), request };
}

test("registers Pi's API-key login, Savant as a chat model and Snap as a decision model", () => {
  assert.equal(config.name, "SubQ");
  assert.equal(config.baseUrl, "https://api.subq.ai/v1");
  assert.equal(config.apiKey, "$SUBQ_API_KEY");
  assert.equal(config.oauth, undefined);
  assert.equal(config.api, "openai-completions");
  assert.equal(config.streamSimple, undefined);
  assert.deepEqual(
    config.models.map((model) => [model.type ?? "chat", model.id]),
    [
      ["chat", "subq-savant-1.4"],
      ["classifier", "subq-snap-1.2"],
    ],
  );
  // Pi finds a decision model's implementation by the model's API.
  assert.equal(config.classifiers[snap.api].classify, classify);
});

test("Savant requests use the fields SubQ accepts", async () => {
  const options = { reasoning: "high", temperature: 0.2, cacheRetention: "long", sessionId: "session-1" };
  const context = { systemPrompt: "Be terse.", messages: [user("Hello")], tools: [readTool] };
  const { request, result } = await chat(answer, { context, ...options });
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(request.url, "https://api.subq.ai/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), "Bearer test-key");
  const { body } = request;
  assert.equal(body.model, "subq-savant-1.4");
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.deepEqual(body.messages, [
    { role: "system", content: "Be terse." },
    { role: "user", content: "Hello" },
  ]);
  assert.equal(body.tools[0].function.name, "read");
  assert.equal(body.reasoning_effort, "high");
  assert.equal(body.temperature, 1);
  assert.equal(body.max_tokens, 128000);
  for (const field of ["max_completion_tokens", "store", "prompt_cache_key", "prompt_cache_retention"]) {
    assert.equal(field in body, false, field);
  }

  // The same request for a model without this extension's settings, to show that each one matters.
  const plain = { ...savant, compat: undefined, samplingParams: undefined };
  const sent = (await chat(answer, { model: plain, context, ...options })).request.body;
  assert.equal(sent.temperature, 0.2);
  assert.equal(sent.max_completion_tokens, 128000);
  assert.equal(sent.store, false);
  assert.equal(sent.prompt_cache_key, "session-1");
  assert.equal(sent.prompt_cache_retention, "24h");
});

test("thinking levels are SubQ's three efforts, and other levels run as SubQ's aliases do", async () => {
  assert.deepEqual(getSupportedThinkingLevels(savant), ["low", "high", "max"]);
  // A session cannot turn Savant's reasoning off: Pi raises "off" to the lowest level offered.
  assert.equal(clampThinkingLevel(savant, "off"), "low");
  const efforts = { minimal: "low", low: "low", medium: "high", high: "high", xhigh: "max", max: "max" };
  for (const [level, effort] of Object.entries(efforts)) {
    const { request } = await chat(answer, { reasoning: level });
    assert.equal(request.body.reasoning_effort, effort, level);
  }
  // A caller that sets no level gets SubQ's default effort.
  const { request } = await chat(answer);
  assert.equal("reasoning_effort" in request.body, false);
});

test("reasoning, answer, usage and cost are read from a Savant stream", async () => {
  const { result } = await chat([
    delta({ role: "assistant", reasoning: "The notice period " }),
    delta({ reasoning: "is ninety days." }),
    delta({ content: "Give 90 days' " }),
    delta({ content: "written notice." }, "stop"),
    usage,
  ]);
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.deepEqual(
    result.content.map((block) => [block.type, block.thinking ?? block.text]),
    [
      ["thinking", "The notice period is ninety days."],
      ["text", "Give 90 days' written notice."],
    ],
  );
  const { input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost } = result.usage;
  assert.deepEqual(
    { input, output, cacheRead, cacheWrite, reasoning, totalTokens },
    { input: 600, output: 200, cacheRead: 400, cacheWrite: 0, reasoning: 150, totalTokens: 1200 },
  );
  // $0.10 input, $0.01 cached input and $0.50 output per million tokens.
  assert.ok(Math.abs(cost.total - (600 * 0.1 + 400 * 0.01 + 200 * 0.5) / 1e6) < 1e-12, String(cost.total));
});

test("tool calls, tool results and images go back to Savant in Chat Completions form", async () => {
  const call = { index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.md"}' } };
  const first = await chat(
    [delta({ reasoning: "I need the file." }), delta({ tool_calls: [call] }, "tool_calls"), usage],
    { context: { messages: [user("Read a.md")], tools: [readTool] } },
  );
  assert.equal(first.result.stopReason, "toolUse", first.result.errorMessage);
  assert.deepEqual(first.result.content.at(-1), {
    type: "toolCall",
    id: "call_1",
    name: "read",
    arguments: { path: "a.md" },
  });

  const toolResult = {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "read",
    content: [{ type: "text", text: "# Title" }],
    isError: false,
    timestamp: Date.now(),
  };
  const image = { type: "image", data: "aGk=", mimeType: "image/png" };
  const messages = [user([{ type: "text", text: "Read a.md" }, image]), first.result, toolResult];
  const second = await chat(answer, { context: { messages, tools: [readTool] } });
  assert.equal(second.result.stopReason, "stop", second.result.errorMessage);
  const [asked, called, returned] = second.request.body.messages;
  // SubQ takes images as base64 data URIs only.
  assert.deepEqual(asked.content[1], { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } });
  assert.equal(called.role, "assistant");
  assert.equal(called.reasoning, "I need the file.");
  assert.deepEqual(called.tool_calls, [
    { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.md"}' } },
  ]);
  assert.deepEqual(returned, { role: "tool", content: "# Title", tool_call_id: "call_1" });
});

test("Savant failures are reported, and Pi can tell an overflow from a rate limit", async () => {
  const failure = (status, type, code, message) => () => json({ error: { message, type, code } }, status);
  // The message names no limit, so the documented error code alone marks the overflow that makes Pi compact.
  const overflow = await chat(failure(400, "invalid_request_error", "context_length_exceeded", "Input is too large."));
  assert.equal(overflow.result.stopReason, "error");
  assert.equal(isContextOverflow(overflow.result, savant.contextWindow), true);

  const limited = await chat(failure(429, "rate_limit_error", "rate_limit_exceeded", "Requests per minute exceeded"));
  assert.equal(limited.result.stopReason, "error");
  assert.match(limited.result.errorMessage, /rate_limit_exceeded/);
  assert.equal(isContextOverflow(limited.result, savant.contextWindow), false);
  assert.equal(isRetryableAssistantError(limited.result), true);

  const denied = await chat(failure(401, "authentication_error", "invalid_api_key", "Missing or invalid key."));
  assert.match(denied.result.errorMessage, /invalid_api_key/);
  assert.equal(isRetryableAssistantError(denied.result), false);

  // SubQ ends a stream that fails midway without an error event, a finish reason or [DONE].
  const cut = await chat(() => new Response(`data: ${JSON.stringify(delta({ content: "Partial" }))}\n\n`));
  assert.equal(cut.result.stopReason, "error");
  assert.ok(cut.result.errorMessage);
});

// Snap. The request and the response are the examples in SubQ's Decisions API reference.
const state = { message: "Asthma patient reports a sore throat and shortness of breath this morning." };
const questions = {
  escalate: {
    type: "bool",
    instructions: "Should a nurse see this chat before the patient books anything?",
    criteria: { true: "Breathing trouble or chest pain", false: "Stable symptoms" },
  },
  queue: {
    type: "choice",
    instructions: "Which team should own this chat?",
    criteria: { nurse_line: "Needs a nurse to assess symptoms today", pharmacy: "Refill or medication question" },
  },
  acuity: {
    type: "score",
    instructions: "How soon should someone respond?",
    criteria: ["Within a week", "Within a day", "Within an hour"],
  },
};
const decision = () => ({
  model: "subq-snap-1.2",
  answers: {
    escalate: { type: "noul", noul: 0.92 },
    queue: { type: "choice", choice: "nurse_line", probabilities: { nurse_line: 1, pharmacy: 0 }, confidence: 1 },
    acuity: {
      type: "score",
      score: 1.86,
      legend: { 0: "Within a week", 1: "Within a day", 2: "Within an hour" },
      probabilities: { 0: 0, 1: 0.13, 2: 0.87 },
      confidence: 0.79,
    },
  },
  usage: { input_tokens: 477, output_tokens: 0 },
});
const refusal = (status, error_type, message) => json({ detail: { error_type, message } }, status);

// Asks Snap. `respond` receives the number of the attempt, starting at 1, and returns its response.
async function decide(respond = () => json(decision()), { context = { state, questions }, ...options } = {}) {
  const requests = [];
  const started = performance.now();
  const result = await classify(snap, context, {
    apiKey: "test-key",
    fetch: async (url, init) => {
      requests.push({ url: String(url), init, headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return respond(requests.length, init);
    },
    ...options,
  });
  return { result, requests, elapsed: performance.now() - started };
}

test("Snap requests follow the Decisions API", async () => {
  const { requests } = await decide();
  assert.equal(requests.length, 1);
  const [{ url, init, headers, body }] = requests;
  assert.equal(url, "https://api.subq.ai/v1/systemone");
  assert.equal(init.method, "POST");
  assert.equal(headers.get("authorization"), "Bearer test-key");
  assert.equal(headers.get("content-type"), "application/json");
  assert.match(headers.get("user-agent"), /^pi\//);
  // Pi's `bool` is `noul` on the wire. Without images the request has no images field.
  assert.deepEqual(body, {
    model: "subq-snap-1.2",
    state,
    questions: { ...questions, escalate: { ...questions.escalate, type: "noul" } },
  });
  assert.equal(questions.escalate.type, "bool");
});

test("Snap takes images as raw base64 with a media type", async () => {
  const images = [
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" },
  ];
  const { requests, result } = await decide(undefined, { context: { state, images, questions } });
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.deepEqual(requests[0].body.images, [
    { mediaType: "image/png", base64: "iVBORw0KGgo=" },
    { mediaType: "image/jpeg", base64: "/9j/4AAQSkZJRg==" },
  ]);
});

test("Snap answers become Pi's answer types, with usage priced by input tokens", async () => {
  const { result } = await decide();
  const { timestamp, usage, ...rest } = result;
  assert.equal(typeof timestamp, "number");
  assert.deepEqual(rest, {
    api: "subq-decisions",
    provider: "subq",
    model: "subq-snap-1.2",
    answers: {
      escalate: { type: "bool", probability: 0.92 },
      queue: { type: "choice", choice: "nurse_line", probabilities: { nurse_line: 1, pharmacy: 0 }, confidence: 1 },
      acuity: { type: "score", score: 1.86, confidence: 0.79 },
    },
    stopReason: "stop",
  });
  const { cost, ...tokens } = usage;
  assert.deepEqual(tokens, { input: 477, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 477 });
  // $0.04 per million input tokens; output is free.
  assert.ok(Math.abs(cost.total - (477 * 0.04) / 1e6) < 1e-12, String(cost.total));
  assert.equal(cost.output, 0);

  const unreported = await decide(() => json({ answers: decision().answers }));
  assert.equal(unreported.result.stopReason, "stop", unreported.result.errorMessage);
  assert.equal("usage" in unreported.result, false);
});

test("Snap request errors are reported once, with SubQ's reason", async () => {
  const invalid = await decide(() =>
    refusal(422, "validation_error", "questions/queue: must have required property 'criteria'"),
  );
  assert.equal(invalid.result.stopReason, "error");
  assert.deepEqual(invalid.result.answers, {});
  assert.equal(
    invalid.result.errorMessage,
    "SubQ Decisions API error (422): validation_error: questions/queue: must have required property 'criteria'",
  );
  // A 400, 401 or 422 will not change on a retry.
  assert.equal(invalid.requests.length, 1);

  const denied = await decide(() => refusal(401, "authentication_error", "Missing API key."));
  assert.equal(denied.result.errorMessage, "SubQ Decisions API error (401): authentication_error: Missing API key.");
  assert.equal(denied.requests.length, 1);

  const untyped = await decide(() => json({ detail: { message: "Input over the token limit." } }, 400));
  assert.equal(untyped.result.errorMessage, "SubQ Decisions API error (400): Input over the token limit.");

  const noKey = await decide(undefined, { apiKey: undefined });
  assert.equal(noKey.result.stopReason, "error");
  assert.equal(noKey.result.errorMessage, "No API key for provider: subq");
  assert.equal(noKey.requests.length, 0);
});

test("responses that are not the Decisions API's are errors", async () => {
  const gateway = await decide(() => new Response("Bad Gateway\n", { status: 502 }), { maxRetries: 0 });
  assert.equal(gateway.result.errorMessage, "SubQ Decisions API error (502): Bad Gateway");
  const empty = await decide(() => new Response(null, { status: 503 }), { maxRetries: 0 });
  assert.equal(empty.result.errorMessage, "SubQ Decisions API error (503): no response body");
  const long = await decide(() => new Response("x".repeat(5000), { status: 500 }), { maxRetries: 0 });
  assert.equal(long.result.errorMessage.length, "SubQ Decisions API error (500): ".length + 2000);

  for (const body of ["<html>login</html>", '"ok"', "[]", "{}", '{"answers":[]}']) {
    const { result } = await decide(() => new Response(body));
    assert.equal(result.stopReason, "error", body);
    assert.equal(result.errorMessage, "SubQ Decisions API returned an unexpected response", body);
  }
});

test("missing or malformed Snap answers are errors that keep the billed usage", async () => {
  const cases = [
    [(answers) => delete answers.queue, "SubQ Decisions API did not return an answer for queue"],
    [(answers) => (answers.escalate.type = "choice"), "SubQ Decisions API did not return a bool answer for escalate"],
    [(answers) => (answers.acuity.type = "noul"), "SubQ Decisions API did not return a score answer for acuity"],
    [(answers) => (answers.queue.type = "score"), "SubQ Decisions API did not return a choice answer for queue"],
    [(answers) => delete answers.queue.choice, "SubQ Decisions API did not return a choice answer for queue"],
    [
      (answers) => (answers.queue.probabilities = [1, 0]),
      "SubQ Decisions API did not return a choice answer for queue",
    ],
    [(answers) => (answers.escalate.noul = "0.92"), "SubQ Decisions API returned an invalid probability for escalate"],
    [(answers) => (answers.acuity.score = null), "SubQ Decisions API returned an invalid score for acuity"],
    [(answers) => delete answers.acuity.confidence, "SubQ Decisions API returned an invalid confidence for acuity"],
    [
      (answers) => (answers.queue.probabilities.pharmacy = "0"),
      "SubQ Decisions API returned an invalid probability for queue.pharmacy",
    ],
  ];
  for (const [damage, message] of cases) {
    const body = decision();
    damage(body.answers);
    const { result } = await decide(() => json(body));
    assert.equal(result.stopReason, "error", message);
    assert.equal(result.errorMessage, message);
    assert.deepEqual(result.answers, {});
    assert.equal(result.usage.input, 477, message);
  }
});

test("429 and 5xx responses are retried with backoff, up to maxRetries", async () => {
  const busy = () => refusal(429, "rate_limit_error", "Rate limit exceeded. Retry after a short delay.");
  const responses = [busy, () => json({}, 529), () => json(decision())];
  const recovered = await decide((attempt) => responses[attempt - 1]());
  assert.equal(recovered.result.stopReason, "stop", recovered.result.errorMessage);
  assert.equal(recovered.result.answers.escalate.probability, 0.92);
  // Two retries by default, after about 0.5s and 1s, each less up to 25% jitter.
  assert.equal(recovered.requests.length, 3);
  assert.ok(recovered.elapsed >= 1100 && recovered.elapsed < 2500, `retries took ${recovered.elapsed}ms`);

  const exhausted = await decide(busy, { maxRetries: 1 });
  assert.equal(exhausted.result.stopReason, "error");
  assert.equal(
    exhausted.result.errorMessage,
    "SubQ Decisions API error (429): rate_limit_error: Rate limit exceeded. Retry after a short delay.",
  );
  assert.equal(exhausted.requests.length, 2);

  const disabled = await decide(() => refusal(529, "overloaded_error", "Overloaded."), { maxRetries: 0 });
  assert.equal(disabled.result.errorMessage, "SubQ Decisions API error (529): overloaded_error: Overloaded.");
  assert.equal(disabled.requests.length, 1);
  assert.ok(disabled.elapsed < 300, `no retry took ${disabled.elapsed}ms`);
});

// A fetch that never answers and rejects when its signal aborts. Like a real request's socket, it keeps
// the event loop alive until then, which the unreferenced timer of AbortSignal.timeout() does not.
const hang = (_attempt, init) =>
  new Promise((_resolve, reject) => {
    const socket = setInterval(() => {}, 1000);
    const abort = () => {
      clearInterval(socket);
      reject(init.signal.reason);
    };
    if (init.signal.aborted) abort();
    else init.signal.addEventListener("abort", abort, { once: true });
  });

test("aborting ends a request or a backoff at once, and a timeout is an error", async () => {
  const before = new AbortController();
  before.abort();
  const never = await decide(hang, { signal: before.signal });
  assert.equal(never.result.stopReason, "aborted");
  assert.ok(never.result.errorMessage);

  const during = new AbortController();
  setTimeout(() => during.abort(), 30);
  const inFlight = await decide(hang, { signal: during.signal });
  assert.equal(inFlight.result.stopReason, "aborted");
  assert.ok(inFlight.elapsed < 300, `abort in flight took ${inFlight.elapsed}ms`);

  const waiting = new AbortController();
  setTimeout(() => waiting.abort(), 30);
  const inBackoff = await decide(() => json({}, 500), { signal: waiting.signal });
  assert.equal(inBackoff.result.stopReason, "aborted");
  assert.equal(inBackoff.requests.length, 1);
  assert.ok(inBackoff.elapsed < 300, `abort in backoff took ${inBackoff.elapsed}ms`);

  const slow = await decide(hang, { timeoutMs: 30 });
  assert.equal(slow.result.stopReason, "error");
  assert.equal(slow.result.errorMessage, "SubQ Decisions API request timed out after 30ms");
  assert.equal(slow.requests.length, 1);

  // The caller's abort wins over a timeout that is also set.
  const both = new AbortController();
  setTimeout(() => both.abort(), 30);
  const aborted = await decide(hang, { signal: both.signal, timeoutMs: 5000 });
  assert.equal(aborted.result.stopReason, "aborted");
  assert.ok(aborted.elapsed < 300, `abort with a timeout took ${aborted.elapsed}ms`);
});

test("request hooks, headers and the default fetch work as for Pi's own decision models", async () => {
  const seen = [];
  const replaced = await decide(undefined, {
    onPayload(payload, model) {
      seen.push(["payload", payload.model, model.id]);
      return { ...payload, state: "replaced" };
    },
    onResponse(response, model) {
      seen.push(["response", response.status, response.headers["content-type"], model.id]);
    },
    // A null value removes a default header.
    headers: { "X-Trace": "abc", "User-Agent": null },
  });
  assert.equal(replaced.result.stopReason, "stop", replaced.result.errorMessage);
  assert.deepEqual(seen, [
    ["payload", "subq-snap-1.2", "subq-snap-1.2"],
    ["response", 200, "application/json", "subq-snap-1.2"],
  ]);
  const [{ headers, body }] = replaced.requests;
  assert.equal(body.state, "replaced");
  assert.equal(headers.get("x-trace"), "abc");
  assert.equal(headers.has("user-agent"), false);
  assert.equal(headers.get("authorization"), "Bearer test-key");

  // A hook that returns nothing keeps the payload.
  const kept = await decide(undefined, { onPayload() {} });
  assert.deepEqual(kept.requests[0].body.state, state);

  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(["global", String(url)]);
    return json(decision());
  };
  try {
    const { result } = await decide(undefined, { fetch: undefined });
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(seen.at(-1), ["global", "https://api.subq.ai/v1/systemone"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a failed connection reports its cause and is not retried", async () => {
  const refused = () => {
    throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:443") });
  };
  const { result, requests } = await decide(refused);
  assert.equal(result.stopReason, "error");
  assert.equal(result.errorMessage, "fetch failed: connect ECONNREFUSED 127.0.0.1:443");
  assert.equal(requests.length, 1);

  const thrown = await decide(() => {
    throw "offline";
  });
  assert.equal(thrown.result.errorMessage, "offline");
});

test("warns at interactive session start when a SubQ model has no API key", async () => {
  const { handlers } = load();
  const notes = [];
  const lookups = [];
  const sessionContext = (provider, hasUI = true, key) => ({
    hasUI,
    model: { provider, id: "subq-savant-1.4" },
    modelRegistry: {
      async getApiKeyForProvider(id) {
        lookups.push(id);
        return key;
      },
    },
    ui: {
      notify(message, type) {
        notes.push({ message, type });
      },
    },
  });

  await handlers.session_start({ type: "session_start" }, sessionContext("subq"));
  await handlers.session_start({ type: "session_start" }, sessionContext("subq", true, "configured-key"));
  await handlers.session_start({ type: "session_start" }, sessionContext("openai"));
  await handlers.session_start({ type: "session_start" }, sessionContext("subq", false));
  await handlers.session_start({ type: "session_start" }, { hasUI: true, model: undefined });

  assert.equal(notes.length, 1);
  assert.equal(notes[0].type, "warning");
  assert.match(notes[0].message, /\/login subq/);
  assert.match(notes[0].message, /SUBQ_API_KEY/);
  assert.deepEqual(lookups, ["subq", "subq"]);
});
