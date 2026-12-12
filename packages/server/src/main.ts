import { createApp } from './app.js';
import { readConfig } from './config.js';
const config = readConfig();
const app = await createApp(config);
await app.listen({ port: config.PORT, host: config.HOST });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
