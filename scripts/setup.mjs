import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { parseEnv } from 'node:util';
const secret = () => randomBytes(32).toString('hex');
let values;
try {
  values = parseEnv(await readFile('.env', 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  values = {
    LIVEKIT_URL: 'http://127.0.0.1:7880',
    LIVEKIT_PUBLIC_URL: 'ws://127.0.0.1:7880',
    LIVEKIT_API_KEY: `dm${randomBytes(8).toString('hex')}`,
    LIVEKIT_API_SECRET: secret(),
    DESKMATE_SERVICE_KEY: secret(),
    DESKMATE_SIGNING_SECRET: secret(),
    RECORDER_URL: 'http://127.0.0.1:5173/recorder.html',
    RECORDING_PATH: '/out',
    DATA_PATH: '../../data/sessions.json',
    ALLOWED_ORIGIN: 'http://localhost:5173',
    HOST: '127.0.0.1',
    PORT: '8787',
  };
  await writeFile(
    '.env',
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n') + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
if (!values.LIVEKIT_API_KEY || !values.LIVEKIT_API_SECRET)
  throw new Error('Existing .env is missing LiveKit credentials');
await mkdir('.local', { recursive: true });
await mkdir('recordings', { recursive: true });
// Local development only: container's non-root recorder needs write access to this bind mount.
if (process.platform !== 'win32') await chmod('recordings', 0o777);
const q = JSON.stringify;
await writeFile(
  '.local/livekit.yaml',
  `port: 7880\nbind_addresses: ["127.0.0.1"]\nrtc:\n  tcp_port: 7881\n  udp_port: 7882\n  node_ip: 127.0.0.1\n  use_external_ip: false\nredis:\n  address: 127.0.0.1:6379\nkeys:\n  ${q(values.LIVEKIT_API_KEY)}: ${q(values.LIVEKIT_API_SECRET)}\n`,
  { mode: 0o600 },
);
await writeFile(
  '.local/egress.yaml',
  `api_key: ${q(values.LIVEKIT_API_KEY)}\napi_secret: ${q(values.LIVEKIT_API_SECRET)}\nws_url: ws://127.0.0.1:7880\ninsecure: true\nredis:\n  address: 127.0.0.1:6379\n`,
  { mode: 0o600 },
);
console.log(
  'Local .env and media configs are ready. Credentials were not printed. Start the stack with docker compose up --build.',
);
