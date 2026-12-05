#!/bin/sh
set -eu
cd /www/apps/backend/current

node - "$@" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { parse } = createRequire(require.resolve('@nestjs/config'))('dotenv');

const readEnv = file => parse(fs.readFileSync(file));
const report = (name, data) => console.log(name, JSON.stringify(data));
const fields = ['OPENAI_API_KEY', 'OPENAI_QA_MODEL'];
const value = (env, name) => (env[name] || '').trim();

function modelRoute(env) {
  const base = (env.OPENAI_BASE_URL || env.OPENAI_API_BASE || '').trim();
  let endpoint = 'default';
  if (base) {
    try { endpoint = new URL(base).origin === 'https://api.openai.com' ? 'official' : 'custom'; }
    catch { endpoint = 'invalid'; }
  }
  const proxyConfigured = ['https_proxy', 'http_proxy', 'all_proxy'].some(name =>
    Boolean((env[name] || env[name.toUpperCase()] || '').trim()));
  return { endpoint, proxyConfigured };
}

function compareFile(source, file) {
  let agent;
  try { agent = readEnv(file); }
  catch { return { source: 'env-file', file, status: 'unreadable' }; }
  return { ...compare('env-file', fields.map(name => value(source, name)), fields.map(name => value(agent, name))),
    file, route: modelRoute(agent) };
}

// Look for project markers only. Open .env files only after identifying AgentBench.
function locateAgentBench() {
  const home = require('node:os').homedir();
  const roots = new Set(['/', '/root', home, '/www', '/www/apps', '/www/env', '/www/wwwroot', '/opt', '/srv', '/data']);
  const parents = new Map([...roots].map(dir => [dir, dir === '/' ? 0 : 2]));
  const projectName = /^(?:agent[-_. ]?bench|community[-_. ]?(?:agent|backend))(?:[-_. ](?:api|backend|prod|deploy))?$/i;
  const collection = /^(?:apps|code|codes|data|deploy|projects|repos|services|workspace|workspaces|wwwroot)$/i;
  const skip = /^(?:\.|node_modules$|releases$|logs?$|backups?$|uploads?$|media$|cache$|docker$|containerd$|mongodb$|postgres$|mysql$|redis$)/i;
  const layout = /^(?:apps|backend|current|data|deploy|env|home|opt|root|shared|srv|www|wwwroot|\.env|\.env\.production|package\.json|(?:docker-)?compose\.ya?ml)$/i;
  const projects = new Set();
  const relatedEntries = new Set();
  const files = new Set();
  const directoryAccess = {};
  const layoutEntries = {};
  const maxDirectories = 400;
  let inspected = 0;

  function hasPackage(dir, names) {
    const manifest = path.join(dir, 'package.json');
    try {
      const stat = fs.statSync(manifest);
      return stat.isFile() && !(stat.size > 256 * 1024) && names.includes(JSON.parse(fs.readFileSync(manifest, 'utf8')).name);
    } catch { return false; }
  }

  for (const [parent, depth] of parents) {
    if (inspected >= maxDirectories) break;
    inspected++;
    let entries;
    try { entries = fs.readdirSync(parent, { withFileTypes: true }); }
    catch (error) {
      if (roots.has(parent)) directoryAccess[parent] = error.code === 'EACCES' ? 'denied' : error.code === 'ENOENT' ? 'absent' : 'unavailable';
      continue;
    }
    if (roots.has(parent)) {
      directoryAccess[parent] = 'readable';
      layoutEntries[parent] = entries.map(entry => entry.name).filter(name => layout.test(name)).sort();
    }
    for (const entry of entries) {
      const dir = path.join(parent, entry.name);
      if (/^[\w .-]{1,64}$/.test(entry.name) && /agent[-_. ]?bench|community[-_. ]?(?:backend|agent)/i.test(entry.name)) relatedEntries.add(dir);
      if (entry.isFile() && /^(?:agent[-_.]?bench\.env|\.env\.agent[-_.]?bench)$/i.test(entry.name)) {
        files.add(dir);
        continue;
      }
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || skip.test(entry.name)) continue;
      if (parent === '/' && collection.test(entry.name) && !parents.has(dir)) parents.set(dir, 2);
      if (depth && (entry.isDirectory() || entry.name === 'current') && !parents.has(dir) && parents.size < maxDirectories) {
        parents.set(dir, depth - 1);
      }
      if (!projectName.test(entry.name) && !hasPackage(dir, ['community-agent', '@community/backend']) &&
          !hasPackage(path.join(dir, 'apps/community-backend'), ['@community/backend'])) continue;
      projects.add(dir);
      for (const suffix of ['apps/community-backend/.env', 'apps/community-backend/.env.production', '.env', '.env.production', 'shared/.env']) {
        const file = path.join(dir, suffix);
        try { if (fs.statSync(file).isFile()) files.add(fs.realpathSync(file)); }
        catch (error) { if (error.code === 'EACCES') directoryAccess[dir] = 'denied'; }
      }
    }
  }
  return { directoryAccess, layoutEntries, relatedEntries: [...relatedEntries], projects: [...projects], files: [...files],
    inspected, atLimit: parents.size >= maxDirectories };
}

function compareAgentBench(source, file) {
  if (file) return compareFile(source, file);
  const containers = spawnSync('docker', ['ps', '-q',
    '--filter', 'label=com.docker.compose.project=community-agent',
    '--filter', 'label=com.docker.compose.service=api'], { encoding: 'utf8' });
  const ids = containers.status === 0 ? containers.stdout.trim().split(/\s+/).filter(Boolean) : [];
  if (!ids.length) {
    const directories = locateAgentBench();
    report('agentbench_directories', directories);
    const { files } = directories;
    if (files.length === 1) return compareFile(source, files[0]);
    if (files.length > 1) return { source: 'multiple-env-files', candidates: files.map(file => compareFile(source, file)) };
    const docker = containers.error?.code === 'ENOENT' ? 'cli-absent' : containers.status === 0 ? 'available' : 'unavailable';
    return { source: containers.status === 0 ? 'no-api-container' : 'docker-unavailable', docker, candidateFiles: files.length };
  }
  if (ids.length > 1) return { source: 'multiple-api-containers' };

  // Compare one-time digests on this host. The container never emits the credential.
  const nonce = randomBytes(32).toString('hex');
  const digest = text => text ? createHmac('sha256', nonce).update(text).digest('hex') : '';
  const probe = [
    'const {createHmac} = require("node:crypto");',
    'const [salt, ...names] = process.argv.slice(1);',
    'const digests = names.map(name => {',
    '  const text = (process.env[name] || "").trim();',
    '  return text ? createHmac("sha256", salt).update(text).digest("hex") : "";',
    '});',
    'console.log(JSON.stringify({ digests, route: (' + modelRoute.toString() + ')(process.env) }));',
  ].join('\n');
  const child = spawnSync('docker', ['exec', ids[0], 'node', '-e', probe, nonce, ...fields], { encoding: 'utf8' });
  if (child.status !== 0) return { source: 'api-container-unreadable' };
  const { digests, route } = JSON.parse(child.stdout);
  return { ...compare('community-agent/api', fields.map(name => digest(value(source, name))), digests), route };
}

function compare(label, left, right) {
  const result = { source: label };
  fields.forEach((name, i) => {
    result[name] = { configured: Boolean(right[i]), matches: left[i] && right[i] ? left[i] === right[i] : null };
  });
  return result;
}

function checkTransport(host) {
  return new Promise(resolve => {
    const state = { dnsResolved: false, tcpConnected: false, tlsVerified: false };
    const socket = require('node:tls').connect({ host, port: 443, servername: host });
    const timer = setTimeout(finish, 5000);
    function finish() {
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    }
    socket.on('lookup', (error, address) => { if (!error && address) state.dnsResolved = true; });
    socket.once('connect', () => { state.tcpConnected = true; });
    socket.once('secureConnect', () => {
      state.tlsVerified = socket.authorized;
      finish();
    });
    socket.once('error', finish);
  });
}

async function probeMissingModel(key) {
  const model = 'gpt-6.2-sol'; // Example Q&A model in AgentBench's community-backend.
  let response;
  try {
    response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({
        model, messages: [{ role: 'user', content: 'Return a JSON object with ok set to true.' }],
        response_format: { type: 'json_object' }, max_completion_tokens: 256,
      }),
    });
    const body = await response.json().catch(() => ({}));
    const errorCodes = ['model_not_found', 'invalid_api_key', 'insufficient_quota', 'rate_limit_exceeded',
      'unsupported_country_region_territory', 'permission_denied', 'invalid_request_error'];
    const errorCode = errorCodes.find(code => code === body.error?.code || code === body.error?.type);
    let validJson = false;
    try { validJson = JSON.parse(body.choices?.[0]?.message?.content)?.ok === true; } catch { /* No usable completion. */ }
    report('openai_model_probe', {
      model, http: response.status, validJson, error: errorCode || (response.ok ? null : 'upstream-error'),
      inputTokens: Number(body.usage?.prompt_tokens) || 0, outputTokens: Number(body.usage?.completion_tokens) || 0,
    });
  } catch (error) {
    const cause = error.cause?.code;
    const codes = ['ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'];
    report('openai_model_probe', { model, http: response?.status || null, validJson: false,
      error: codes.includes(cause) ? cause : error.name === 'TimeoutError' ? 'timeout' : 'unreachable' });
    if (!response) report('openai_transport_probe', await checkTransport('api.openai.com'));
  }
}

async function main() {
  const sourceFile = '/www/env/backend/.env';
  const source = readEnv(sourceFile);
  const release = readEnv('.env');
  for (const name of [...fields, 'DEEPSEEK_API_KEY', 'DEEPSEEK_QA_MODEL']) {
    const a = value(source, name);
    const b = value(release, name);
    report('ask_env', { name, source: Boolean(a), release: Boolean(b), matches: a && b ? a === b : null });
  }
  const { envValidationSchema } = require('./dist/src/config/env.validation');
  const { value: config, error } = envValidationSchema.validate(release, { allowUnknown: true });
  if (error) throw new Error('invalid release configuration');
  const mediaPath = path.resolve(config.MEDIA_STORAGE_ROOT);
  const fromRelease = fs.existsSync(mediaPath) ? path.relative('/www/apps/backend/releases', fs.realpathSync(mediaPath)) : null;
  report('backend_env', {
    production: config.NODE_ENV === 'production', port: config.PORT, standardPrefix: config.API_PREFIX === 'api/v1',
    mongoConfigured: Boolean(value(release, 'MONGO_URI')), transactions: config.MONGO_REQUIRE_TRANSACTIONS,
    syncIndexes: config.MONGO_SYNC_INDEXES_ON_BOOT, redis: config.REDIS_ENABLED, oauth: config.AUTH_ENABLE_OAUTH,
    corsOriginCount: (config.CORS_ORIGINS || '').split(',').filter(origin => origin.trim()).length,
    jwtPair: Boolean(config.JWT_ACCESS_SECRET && config.JWT_REFRESH_SECRET && config.JWT_ACCESS_SECRET !== config.JWT_REFRESH_SECRET),
    mediaOutsideReleases: fromRelease === null ? null : fromRelease.startsWith('..' + path.sep) || fromRelease === '..',
    askEnabled: config.ASK_ENABLED, modelConcurrency: config.ASK_MODEL_CONCURRENCY,
  });
  report('agentbench_compare', compareAgentBench(source, process.argv[2]));
  if (process.env.ASK_CONFIG_ONLY === '1') {
    report('backend_model_route', modelRoute(release));
    await Promise.all(['api.openai.com', 'www.aliyun.com'].map(async host => {
      report('https_transport', { host, ...await checkTransport(host) });
    }));
    return;
  }
  if (!config.ASK_ENABLED) return;

  const traceId = 'ask-check-' + randomUUID();
  const prefix = config.API_PREFIX.replace(/^\/+|\/+$/g, '');
  const url = new URL('http://127.0.0.1:' + config.PORT);
  url.pathname = '/' + [prefix, 'search/ask'].filter(Boolean).join('/');
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: { 'content-type': 'application/json', 'x-trace-id': traceId },
    body: JSON.stringify({ question: '站内公开资料提到了哪些 Steam 游戏热度变化？' }),
  });
  const stream = await response.text();
  report('ask_probe', { traceId, http: response.status, result: /^event:\s*result\s*$/m.test(stream) });
  const logs = spawnSync('pm2', ['logs', 'mononest-api', '--nostream', '--raw', '--lines', '300'], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 12000,
  });
  if (logs.status !== 0) throw new Error('pm2 log unavailable');
  const plain = logs.stdout.replace(/\x1b\[[0-9;]*m/g, '');
  const record = (plain.match(/\{[^{}]{0,4000}\}/g) || []).find(entry =>
    entry.includes(traceId) && /["']?event["']?\s*:\s*["']search_ask["']/.test(entry));
  if (!record) throw new Error('trace unavailable');
  const counts = {};
  for (const name of ['candidates', 'openai', 'deepseek', 'inputTokens', 'outputTokens']) {
    const match = record.match(new RegExp(`["']?${name}["']?\\s*:\\s*(\\d+)`));
    if (!match) throw new Error('missing usage counters');
    counts[name] = Number(match[1]);
  }
  report('ask_usage', { traceId, ...counts });
  if (value(release, 'OPENAI_API_KEY') && !value(release, 'OPENAI_QA_MODEL')) {
    await probeMissingModel(value(release, 'OPENAI_API_KEY'));
  }
}

main().catch(() => {
  console.error('ask_check_incomplete: see the last completed check; raw config and process logs are withheld');
  process.exitCode = 1;
});
NODE
