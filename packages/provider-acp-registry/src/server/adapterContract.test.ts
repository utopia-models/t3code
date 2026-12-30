import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeAcpContractDriver, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  ACP_REGISTRY_PROVIDER,
  acpRegistrySupportsNativeGoals,
  makeAcpRegistryAdapter,
} from "./adapter.ts";

const FIXTURE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  enabled: true,
  agentId: "fixture-agent",
});

const stubHttpLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ version: "1.0.0", agents: [] })),
    ),
  ),
);

const acpRegistryLayer = AcpRegistrySupport.layerFromHost.pipe(Layer.provide(stubHttpLayer));

AdapterContract.suite("AcpRegistryAdapter", {
  ...makeAcpContractDriver({
    driver: ACP_REGISTRY_PROVIDER,
    defaultModel: "default",
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp-registry-contract"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  }),
  layer: acpRegistryLayer,
});

describe("AcpRegistryAdapter goals", () => {
  it.effect("refreshes provider capabilities after the coordinator publishes commands", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeAcpRuntime();
      const adapter = yield* makeAcpRegistryAdapter({
        instanceId: ProviderInstanceId.make("acp-registry-goal-refresh"),
        settings: FIXTURE_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => Effect.succeed(fake.attach(input)),
      });
      const harness = yield* AdapterHarness.open(adapter);

      yield* fake.controller.emitAvailableCommands([
        { name: "goal", description: "Set a native goal" },
      ]);
      const enabled = yield* harness.awaitEventOf(
        "provider_session.updated",
        (event) => event.providerSession.capabilities.turns.supportsNativeGoals === true,
        "native goals enabled",
      );
      expect(enabled.providerSession.capabilities.turns.supportsNativeGoals).toBe(true);

      yield* fake.controller.emitAvailableCommands([]);
      const disabled = yield* harness.awaitEventOf(
        "provider_session.updated",
        (event) => event.providerSession.capabilities.turns.supportsNativeGoals === false,
        "native goals disabled",
      );
      expect(disabled.providerSession.capabilities.turns.supportsNativeGoals).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(acpRegistryLayer.pipe(Layer.provideMerge(AdapterHarness.testLayer()))),
    ),
  );

  it("follows the agent's advertised native goal command", () => {
    expect(acpRegistrySupportsNativeGoals(Option.none())).toBe(false);
    expect(
      acpRegistrySupportsNativeGoals(
        Option.some({ slashCommands: [{ name: "goal" }], skills: [] }),
      ),
    ).toBe(true);
    expect(acpRegistrySupportsNativeGoals(Option.some({ slashCommands: [], skills: [] }))).toBe(
      false,
    );
  });
});
