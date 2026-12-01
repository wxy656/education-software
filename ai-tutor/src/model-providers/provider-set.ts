import type { ModelProvider } from "../ai-harness/index.js";
import {
  DemoModelProvider,
  type DemoModelProviderOptions,
} from "./demo-provider.js";
import {
  RemoteAPIModelProvider,
  type RemoteAPIProviderOptions,
} from "./remote-api-provider.js";

export interface DefaultModelProviderSetOptions {
  remote?: RemoteAPIProviderOptions;
  demo?: DemoModelProviderOptions;
}

export function createDefaultModelProviderSet(
  options: DefaultModelProviderSetOptions = {},
): ModelProvider[] {
  const providers: ModelProvider[] = [];
  if (options.remote !== undefined) {
    providers.push(new RemoteAPIModelProvider(options.remote));
  }
  providers.push(new DemoModelProvider(options.demo));
  return providers;
}
