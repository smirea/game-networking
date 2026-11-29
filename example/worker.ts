import { handleSignal, SignalHub, type SignalEnv } from "../src/worker/index.ts";

export { SignalHub };

export default {
  fetch: (request, env) => handleSignal(request, env),
} satisfies ExportedHandler<SignalEnv>;
