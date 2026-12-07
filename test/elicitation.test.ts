import { describe, expect, it } from "vitest";

import {
  clientSupportsLodyElicitation,
  rewriteMiniMaxElicitationParams,
} from "../src/elicitation.js";

describe("MiniMax elicitation translation", () => {
  it("detects clientCapabilities._meta.lody.elicitation v1", () => {
    expect(
      clientSupportsLodyElicitation({
        _meta: { lody: { elicitation: { version: 1 } } },
      }),
    ).toBe(true);
    expect(clientSupportsLodyElicitation({})).toBe(false);
  });

  it("annotates <stepId>__other companion properties with customAnswerFor and questions", () => {
    const rewritten = rewriteMiniMaxElicitationParams({
      mode: "form",
      sessionId: "sess-1",
      message: "Choose deployment target",
      requestedSchema: {
        type: "object",
        properties: {
          env: {
            type: "string",
            title: "Which environment?",
            oneOf: [
              { const: "staging", title: "Staging", description: "Pre-prod" },
              { const: "prod", title: "Production" },
            ],
          },
          env__other: {
            type: "string",
            title: "Which environment? — Other",
            description: "Specify custom environment",
          },
          features: {
            type: "array",
            title: "Select features",
            items: {
              anyOf: [
                { const: "a", title: "Feature A" },
                { const: "b", title: "Feature B" },
              ],
            },
          },
          features__other_: {
            type: "string",
            title: "Select features — Other",
          },
        },
      },
    });

    expect(rewritten).toBeDefined();
    const props = (
      rewritten?.["requestedSchema"] as {
        properties: Record<string, Record<string, unknown>>;
      }
    ).properties;
    expect(props["env__other"]?.["_meta"]).toEqual({
      lody: {
        elicitation: {
          version: 1,
          customAnswerFor: "env",
          secret: false,
        },
      },
    });
    expect(props["features__other_"]?.["_meta"]).toEqual({
      lody: {
        elicitation: {
          version: 1,
          customAnswerFor: "features",
          secret: false,
        },
      },
    });

    const meta = (
      rewritten?.["_meta"] as {
        lody: { elicitation: { questions: unknown[] } };
      }
    ).lody.elicitation;
    expect(meta.questions).toEqual([
      {
        id: "env",
        question: "Which environment?",
        header: "Which environment?",
        options: [
          { label: "Staging", description: "Pre-prod" },
          { label: "Production" },
        ],
        multiSelect: false,
        allowCustomAnswer: true,
      },
      {
        id: "features",
        question: "Select features",
        header: "Select features",
        options: [{ label: "Feature A" }, { label: "Feature B" }],
        multiSelect: true,
        allowCustomAnswer: true,
      },
    ]);
  });

  it("leaves plain forms without companion __other properties untouched", () => {
    expect(
      rewriteMiniMaxElicitationParams({
        mode: "form",
        sessionId: "sess-1",
        message: "Plain form",
        requestedSchema: {
          type: "object",
          properties: {
            answer: { type: "string", title: "Enter name" },
          },
        },
      }),
    ).toBeUndefined();
  });
});
