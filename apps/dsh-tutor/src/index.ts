import { createEduHarness } from '../dsh-profile/harness.js';
import { createRuntimeAdapter } from '../dsh-adapter/runtime-adapter.js';
import { createTutorServer } from './server.js';

const harness = await createEduHarness();
const runtime = createRuntimeAdapter(harness);
const server = createTutorServer(runtime);
server.listen(harness.config.port, harness.config.host);

function shutdown() {
  server.close(() => runtime.dispose());
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
