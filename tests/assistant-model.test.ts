import test from "node:test";
import assert from "node:assert/strict";
import { requestAssistantOutput } from "../src/assistant-model.js";

const context = {
  action: "spending",
  budget: { month: "2026-12", remaining: "3510.00" },
};
const env = {
  AI_BASE_URL: "http://model.test/v1",
  AI_MODEL: "test",
  AI_API_KEY: "test-only",
};

function provider(...explanations: string[]) {
  const calls: { body: any; signal: AbortSignal | null | undefined }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    calls.push({ body: JSON.parse(String(init?.body)), signal: init?.signal });
    const explanation =
      explanations[Math.min(calls.length - 1, explanations.length - 1)];
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              explanation,
              meals: [],
              alternatives: [],
            }),
          },
        },
      ],
    });
  };
  return { calls, fetch };
}

test("supplied amounts with currency formatting and negative signs remain valid", async () => {
  const signed = provider(
    "Your balance is $3,510.00 and the variance is -25.50.",
  );
  const result = await requestAssistantOutput(context, ["3510.00", "-25.50"], {
    env,
    fetch: signed.fetch,
  });
  assert.equal(
    result.explanation,
    "Your balance is $3,510.00 and the variance is -25.50.",
  );
  assert.equal(signed.calls.length, 1);
});

test("dates and numbered lists cause a bounded retry instead of leaking unverified figures", async () => {
  for (const first of [
    "For December 2026, your budget has room.",
    "1. Your budget has room.",
  ]) {
    const mock = provider(
      first,
      "Your protected reserve is separate from unpaid expenses.",
    );
    const result = await requestAssistantOutput(context, ["3510.00"], {
      env,
      fetch: mock.fetch,
    });
    assert.equal(
      result.explanation,
      "Your protected reserve is separate from unpaid expenses.",
    );
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[0].signal, mock.calls[1].signal);
    assert.match(mock.calls[1].body.messages.at(-1).content, /no digits/);
  }
});

test("invented financial figures are never accepted, even after retry", async () => {
  const mock = provider("You can spend $99999.");
  await assert.rejects(
    requestAssistantOutput(context, ["3510.00"], { env, fetch: mock.fetch }),
    (error: any) =>
      error.status === 502 && /unverified number/.test(error.message),
  );
  assert.equal(mock.calls.length, 2);
  assert(!JSON.stringify(mock.calls[1].body).includes("99999"));
});

test("a grounded correction replaces the rejected response", async () => {
  const mock = provider(
    "You can spend $99999.",
    "Unpaid expenses reduce the money available for groceries.",
  );
  const result = await requestAssistantOutput(context, ["3510.00"], {
    env,
    fetch: mock.fetch,
  });
  assert.equal(
    result.explanation,
    "Unpaid expenses reduce the money available for groceries.",
  );
  assert.equal(mock.calls.length, 2);
});

test("provider errors do not consume another attempt", async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    calls++;
    return Response.json({}, { status: 429 });
  };
  await assert.rejects(
    requestAssistantOutput(context, [], { env, fetch }),
    (error: any) =>
      error.status === 429 && /usage limit reached/.test(error.message),
  );
  assert.equal(calls, 1);
});

test("supported Groq models use a closed strict schema while other providers retain JSON mode", async () => {
  for (const configuration of [
    {
      url: "https://api.groq.com/openai/v1",
      model: "openai/gpt-oss-20b",
      strict: true,
    },
    {
      url: "https://api.groq.com/openai/v1/",
      model: "openai/gpt-oss-120b",
      strict: true,
    },
    {
      url: "https://api.groq.com/openai/v1",
      model: "other-model",
      strict: false,
    },
    { url: "http://model.test/v1", model: "openai/gpt-oss-20b", strict: false },
  ]) {
    const mock = provider("Review your supplied records.");
    await requestAssistantOutput(context, [], {
      env: {
        ...env,
        AI_BASE_URL: configuration.url,
        AI_MODEL: configuration.model,
      },
      fetch: mock.fetch,
    });
    const format = mock.calls[0].body.response_format;
    assert.equal(
      format.type,
      configuration.strict ? "json_schema" : "json_object",
    );
    if (configuration.strict) {
      assert.equal(format.json_schema.strict, true);
      for (const object of [
        format.json_schema.schema,
        format.json_schema.schema.properties.meals.items,
        format.json_schema.schema.properties.alternatives.items,
      ]) {
        assert.equal(object.additionalProperties, false);
        assert.deepEqual(
          [...object.required].sort(),
          Object.keys(object.properties).sort(),
        );
      }
      assert.equal(
        format.json_schema.schema.properties.meals.items.properties.steps.type,
        "string",
      );
    }
  }
});

test("a provider JSON-generation failure is retried once without echoing rejected content", async () => {
  const mock = provider("Review the compatible alternatives.");
  const requests: RequestInit[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    requests.push(init!);
    if (requests.length === 1)
      return Response.json(
        {
          error: {
            code: "json_validate_failed",
            message: "private-provider-content",
            failed_generation: "private-generated-content",
          },
        },
        { status: 400 },
      );
    return mock.fetch(url, init);
  };
  const result = await requestAssistantOutput({ action: "alternatives" }, [], {
    env,
    fetch,
  });
  assert.equal(result.explanation, "Review the compatible alternatives.");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal, requests[1].signal);
  assert.match(
    JSON.parse(String(requests[1].body)).messages.at(-1).content,
    /validate the generated JSON/,
  );
  assert(!String(requests[1].body).includes("private-"));
});

test("repeated JSON-generation errors stop at the shared attempt limit", async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    calls++;
    return Response.json(
      { error: { code: "json_validate_failed" } },
      { status: 400 },
    );
  };
  await assert.rejects(
    requestAssistantOutput(context, [], { env, fetch }),
    (error: any) =>
      error.status === 502 &&
      error.details.providerCode === "json_validate_failed",
  );
  assert.equal(calls, 2);
});

test("configuration errors and rate limits are not retried as JSON failures", async () => {
  for (const status of [400, 401, 429]) {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls++;
      return Response.json(
        { error: { code: "invalid_request_error" } },
        { status },
      );
    };
    await assert.rejects(requestAssistantOutput(context, [], { env, fetch }));
    assert.equal(calls, 1);
  }
});

test("provider failures distinguish limits, credentials, size, format and outages without exposing raw data", async () => {
  for (const scenario of [
    {
      status: 429,
      code: "rate_limit_exceeded",
      localStatus: 429,
      message: /Try again in 13 seconds/,
    },
    {
      status: 401,
      code: "invalid_api_key",
      localStatus: 503,
      message: /API key or model access/,
    },
    {
      status: 403,
      code: "permission_denied",
      localStatus: 503,
      message: /API key or model access/,
    },
    {
      status: 413,
      code: "request_too_large",
      localStatus: 502,
      message: /size limit/,
    },
    {
      status: 400,
      code: "json_validate_failed",
      localStatus: 502,
      message: /valid structured response/,
    },
    {
      status: 422,
      code: "unprocessable_entity",
      localStatus: 502,
      message: /rejected the request/,
    },
    {
      status: 503,
      code: "service_unavailable",
      localStatus: 503,
      message: /HTTP 503/,
    },
  ]) {
    const fetch: typeof globalThis.fetch = async () =>
      Response.json(
        {
          error: {
            code: scenario.code,
            message: "private-key-and-budget-content",
            failed_generation: "private-generated-text",
          },
        },
        { status: scenario.status, headers: { "retry-after": "12.3" } },
      );
    await assert.rejects(
      requestAssistantOutput(context, [], { env, fetch }),
      (error: any) => {
        assert.equal(error.status, scenario.localStatus);
        assert.match(error.message, scenario.message);
        assert.equal(error.details.providerStatus, scenario.status);
        assert.equal(error.details.providerCode, scenario.code);
        assert(!JSON.stringify(error).includes("private-"));
        assert(!error.message.includes("private-"));
        return true;
      },
    );
  }
});

test("non-JSON provider errors and untrusted codes still give a safe actionable message", async () => {
  for (const response of [
    new Response("private-upstream-page", { status: 502 }),
    Response.json({ error: { code: "private-key!" } }, { status: 400 }),
  ]) {
    const fetch: typeof globalThis.fetch = async () => response;
    await assert.rejects(
      requestAssistantOutput(context, [], { env, fetch }),
      (error: any) => {
        assert.match(error.message, /HTTP/);
        assert.equal(error.details.providerCode, undefined);
        assert(!JSON.stringify(error).includes("private-"));
        return true;
      },
    );
  }
});

test("invalid structured responses still fail validation", async () => {
  const fetch: typeof globalThis.fetch = async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({ explanation: "Incomplete result." }),
          },
        },
      ],
    });
  await assert.rejects(requestAssistantOutput(context, [], { env, fetch }), {
    name: "ZodError",
  });
});

function mealProvider(steps: unknown): typeof globalThis.fetch {
  return async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              explanation: "Use your available inventory for a simple meal.",
              meals: [
                {
                  name: "Simple vegetable bowl",
                  ingredientIds: ["inventory-test"],
                  steps,
                  additionalIngredients: [],
                },
              ],
              alternatives: [],
            }),
          },
        },
      ],
    });
}

test("meal instructions accept text and normalize a list of steps to displayable text", async () => {
  const mealContext = {
    action: "meals",
    inventory: [{ id: "inventory-test" }],
  };
  const instructions = "Prepare the vegetables.\nCombine and serve.";
  for (const steps of [
    instructions,
    ["Prepare the vegetables.", "Combine and serve."],
  ]) {
    const result = await requestAssistantOutput(mealContext, [], {
      env,
      fetch: mealProvider(steps),
    });
    assert.equal(result.meals[0].steps, instructions);
    assert.deepEqual(result.meals[0].ingredientIds, ["inventory-test"]);
  }
});

test("normalizing meal steps preserves validation of content and total length", async () => {
  for (const steps of [
    ["Prepare the vegetables.", 42],
    [{ instruction: "Serve." }],
    [],
    ["   "],
    null,
    ["a".repeat(1000), "b".repeat(1000)],
    ["a".repeat(2001)],
  ]) {
    await assert.rejects(
      requestAssistantOutput({ action: "meals" }, [], {
        env,
        fetch: mealProvider(steps),
      }),
      { name: "ZodError" },
    );
  }
});

test("overfull suggestions are validated and capped at five without another provider call", async () => {
  for (const field of ["meals", "alternatives"] as const) {
    for (const count of [0, 5, 6, 12]) {
      const suggestions = Array.from({ length: count }, (_, index) =>
        field === "meals"
          ? {
              name: `Meal ${index}`,
              ingredientIds: ["inventory-test"],
              steps: "Combine and serve.",
              additionalIngredients: [],
            }
          : {
              listItemId: `list-item-${index}`,
              productId: `product-${index}`,
              reason: "Compare this available product.",
            },
      );
      let calls = 0;
      const fetch: typeof globalThis.fetch = async () => {
        calls++;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  explanation:
                    "Review these suggestions before making changes.",
                  meals: [],
                  alternatives: [],
                  [field]: suggestions,
                }),
              },
            },
          ],
        });
      };
      const result = await requestAssistantOutput({ action: field }, [], {
        env,
        fetch,
      });
      assert.deepEqual(result[field], suggestions.slice(0, 5));
      assert.equal(calls, 1);
    }
  }
});

test("invalid suggestions beyond the display limit still fail schema validation", async () => {
  for (const field of ["meals", "alternatives"] as const) {
    const valid =
      field === "meals"
        ? {
            name: "Meal",
            ingredientIds: ["inventory-test"],
            steps: "Combine and serve.",
            additionalIngredients: [],
          }
        : {
            listItemId: "list-item",
            productId: "product",
            reason: "Compare this product.",
          };
    const fetch: typeof globalThis.fetch = async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                explanation: "Review these suggestions.",
                meals: [],
                alternatives: [],
                [field]: [
                  ...Array.from({ length: 5 }, () => valid),
                  {
                    ...valid,
                    ...(field === "meals"
                      ? { ingredientIds: [42] }
                      : { productId: 42 }),
                  },
                ],
              }),
            },
          },
        ],
      });
    await assert.rejects(
      requestAssistantOutput({ action: field }, [], { env, fetch }),
      { name: "ZodError" },
    );
  }
});
