import http from 'node:http';

/**
 * FAULT INJECTION ONLY. A minimal Docker Engine API client over the Unix
 * socket mounted into the scenarios/tests containers (docker-compose.yml).
 * The runner uses it to kill and restart worker containers, the way an
 * operator or a crash would; it never uses it to read or change system state.
 * No dependency: plain HTTP over /var/run/docker.sock.
 */

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const PROJECT = process.env.COMPOSE_PROJECT ?? 'parikshahub';

function request(method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, method, path, timeout: 30_000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('docker API timeout')));
    req.end();
  });
}

export interface ContainerInfo {
  id: string;
  name: string;
  state: string;
}

/** Running containers of one compose service, e.g. "admit-card-worker". */
export async function serviceContainers(service: string, all = false): Promise<ContainerInfo[]> {
  const filters = JSON.stringify({ label: [`com.docker.compose.project=${PROJECT}`, `com.docker.compose.service=${service}`] });
  const res = await request('GET', `/containers/json?all=${all}&filters=${encodeURIComponent(filters)}`);
  if (res.status !== 200) throw new Error(`docker list failed: ${res.status} ${res.body}`);
  return (JSON.parse(res.body) as { Id: string; Names: string[]; State: string }[])
    .map((c) => ({ id: c.Id, name: c.Names[0]?.replace(/^\//, '') ?? c.Id, state: c.State }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** SIGKILL: the process gets no chance to clean up, like a crash or an OOM kill. */
export async function killContainer(id: string): Promise<void> {
  const res = await request('POST', `/containers/${id}/kill?signal=SIGKILL`);
  if (res.status !== 204) throw new Error(`docker kill failed: ${res.status} ${res.body}`);
}

/** Graceful stop (SIGTERM, then SIGKILL after 10 s), like taking a service down. */
export async function stopContainer(id: string): Promise<void> {
  const res = await request('POST', `/containers/${id}/stop?t=10`);
  if (res.status !== 204 && res.status !== 304) throw new Error(`docker stop failed: ${res.status} ${res.body}`);
}

export async function startContainer(id: string): Promise<void> {
  const res = await request('POST', `/containers/${id}/start`);
  if (res.status !== 204 && res.status !== 304) throw new Error(`docker start failed: ${res.status} ${res.body}`);
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    return (await request('GET', '/_ping')).status === 200;
  } catch {
    return false;
  }
}
