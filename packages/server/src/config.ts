import { z } from 'zod';

const schema = z.object({
  LIVEKIT_URL: z.url(),
  LIVEKIT_PUBLIC_URL: z.url(),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(32),
  DESKMATE_SERVICE_KEY: z.string().min(32),
  DESKMATE_SIGNING_SECRET: z.string().min(32),
  RECORDER_URL: z.url(),
  RECORDING_PATH: z.string().default('/out'),
  DATA_PATH: z.string().default('../../data/sessions.json'),
  ALLOWED_ORIGIN: z.url().default('http://localhost:5173'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  API_RATE_LIMIT: z.coerce.number().int().min(1).max(100000).default(180),
});
export type Config = z.infer<typeof schema>;
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
