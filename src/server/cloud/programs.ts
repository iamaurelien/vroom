import type { Programs } from './supervisor.ts';

/** Paths inside the hosted image (see the `hosted` stage of the Dockerfile). */
export function programs(env: Record<string, string | undefined> = process.env): Programs {
  const shared: Record<string, string> = {};
  for (const key of [
    'TESLA_SIGNING_PROXY',
    'TELEMETRY_CA_FILE',
    'NODE_EXTRA_CA_CERTS',
    'MQTT_HOST',
    'STATIC_DIR',
    'GEONAMES_PATH',
  ]) {
    const value = env[key];
    if (value) shared[key] = value;
  }
  return {
    vroom: ['node', '/app/dist/server/main.js'],
    cli: ['node', '/app/dist/server/cli.js'],
    ingestor: ['python3', '/app/ingestor/ingestor.py'],
    env: shared,
  };
}
