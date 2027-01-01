import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { extractKimiElicitationForm, makeKimiPromptOutcomeWatch } from "./kimiAcp.ts";

const SESSION_ID = "session_06abd65a-ab8c-4f7a-a504-9b105fc7cd0d";
const endTurn = { stopReason: "end_turn" } as const;
// Records trimmed from Kimi Code 2.5.3's wire.jsonl after the follow-up model request failed.
const failedTurn = (turnId: number) =>
  JSON.stringify({
    type: "turn.ended",
    agentId: "main",
    turnId,
    reason: "failed",
    error: {
      code: "provider.overloaded",
      message: "upstream overloaded",
      name: "APIProviderOverloadedError",
      details: { statusCode: 500 },
      retryable: true,
    },
    durationMs: 138873,
    time: 1794813146537,
  }) + "\n";
const completedTurn = (turnId: number) =>
  JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "completed" }) + "\n";

it.layer(NodeServices.layer)("makeKimiPromptOutcomeWatch", (it) => {
  it.effect("fails only the turn this prompt ended, once Kimi writes its outcome", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const agentDirectory = path.join(home, "sessions", "wd_proj_1", SESSION_ID, "agents", "main");
      yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
      const wire = path.join(agentDirectory, "wire.jsonl");
      // An earlier turn's failure is history, not this prompt's outcome.
      yield* fileSystem.writeFileString(wire, failedTurn(0));
      const append = (text: string) => fileSystem.writeFileString(wire, text, { flag: "a" });
      // Signals once a poll has closed the log, so the check is already waiting for its next poll.
      const polls = yield* Queue.unbounded<void>();
      const watch = yield* makeKimiPromptOutcomeWatch(home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          open: (path, options) =>
            Effect.addFinalizer(() => Queue.offer(polls, undefined)).pipe(
              Effect.andThen(fileSystem.open(path, options)),
            ),
        }),
      );

      const completed = yield* watch(SESSION_ID);
      yield* append(completedTurn(1));
      assert.isUndefined(yield* completed(endTurn));
      yield* Queue.take(polls);

      // Kimi answers the prompt before `turn.ended` reaches disk.
      const failed = yield* watch(SESSION_ID);
      yield* append(failedTurn(2).slice(0, 40));
      const pending = yield* failed(endTurn).pipe(Effect.forkChild);
      yield* Queue.take(polls);
      yield* append(failedTurn(2).slice(40));
      yield* TestClock.adjust("50 millis");
      assert.deepStrictEqual(yield* Fiber.join(pending), {
        class: "provider_error",
        message: "upstream overloaded",
        code: "provider.overloaded",
        retryable: true,
      });
    }),
  );
});

const choice = (label: string) => ({ const: label, title: label, description: label });
const question = (title: string) => ({
  type: "string",
  title,
  description: "",
  oneOf: [choice("First (Recommended)"), choice("Second"), choice("Third")],
});
const companion = { type: "string", title: "Other (type your own)" };
const kimiForm = {
  elicitationId: "question_74eba040-d5da-4851-8ef1-ef16580825af",
  sessionId: "session",
  mode: "form",
  message: [
    "How should Chiron report work to you?",
    "What may Chiron do without asking first?",
    "Which ACP Registry problem should the swarm inspect first?",
    "What is the top outcome you want today?",
  ].join("\n"),
  requestedSchema: {
    type: "object",
    properties: {
      q0: question("Reporting"),
      q0_other: companion,
      q1: question("Autonomy"),
      q1_other: companion,
      q2: question("ACP"),
      q2_other: companion,
      q3: question("Priority"),
      q3_other: companion,
    },
  },
} as const;

it("keeps Kimi's four question texts with their own choices and answers", () => {
  const form = extractKimiElicitationForm(kimiForm);
  assert.isDefined(form);
  assert.deepStrictEqual(
    form.questions.map((question) => [question.header, question.question]),
    [
      ["Reporting", "How should Chiron report work to you?"],
      ["Autonomy", "What may Chiron do without asking first?"],
      ["ACP", "Which ACP Registry problem should the swarm inspect first?"],
      ["Priority", "What is the top outcome you want today?"],
    ],
  );
  assert.deepStrictEqual(
    form.respond({ q0: "First (Recommended)", q1: "Full access", q3: "Third" }),
    {
      action: "accept",
      content: { q0: "First (Recommended)", q1_other: "Full access", q3: "Third" },
    },
  );
});

it("leaves a different or multiline Kimi form to the generic reader", () => {
  assert.isUndefined(
    extractKimiElicitationForm({
      ...kimiForm,
      message: "One question\nwith a line break\nThird line\nFourth line\nFifth line",
    }),
  );
  assert.isUndefined(
    extractKimiElicitationForm({
      ...kimiForm,
      requestedSchema: {
        ...kimiForm.requestedSchema,
        properties: {
          ...kimiForm.requestedSchema.properties,
          q2: { ...question("ACP"), description: "Its own question" },
        },
      },
    }),
  );
});
