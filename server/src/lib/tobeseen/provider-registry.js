import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { ToBeSeenApiProvider } from './api-provider.js';
import { LocalToBeSeenProvider } from './local-provider.js';

function localConfig(env) {
  return {
    provider: new LocalToBeSeenProvider(),
    credentialId: env.TOBESEEN_CREDENTIAL_ID || 'local',
    callbackSecret: env.TOBESEEN_CALLBACK_SECRET || 'local-callback-secret',
    endpointRef: env.TOBESEEN_CALLBACK_ENDPOINT_REF || 'local',
  };
}

function tbsConfig(env, { fetchImpl } = {}) {
  const apiKey = env.TOBESEEN_API_KEY;
  let provider;
  try {
    provider = new ToBeSeenApiProvider({
      apiKey,
      baseUrl: env.TOBESEEN_BASE_URL || undefined,
      fetchImpl,
    });
  } catch {
    return null;
  }

  const secret = env.TOBESEEN_CALLBACK_SECRET;
  const endpointRef = env.TOBESEEN_CALLBACK_ENDPOINT_REF;
  let callbackUrl;
  if (secret && secret !== apiKey && /^[a-z\d_-]{16,128}$/iu.test(endpointRef ?? '')) {
    try {
      const url = new URL(env.TOBESEEN_CALLBACK_URL);
      if (
        url.protocol === 'https:' &&
        url.hostname.includes('.') &&
        !isIP(url.hostname) &&
        !url.hostname.endsWith('.localhost') &&
        !url.hostname.endsWith('.local') &&
        url.pathname === `/callbacks/tobeseen/${endpointRef}` &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      )
        callbackUrl = url.href;
    } catch {
      // Missing or invalid optional callback configuration uses polling only.
    }
  }
  const credentialId = `tbs-${createHash('sha256').update(apiKey).digest('hex')}`;
  return {
    provider,
    durableWrites: true,
    opaqueCursor: true,
    credentialId,
    callbackUrl,
    callbackSecret: callbackUrl ? secret : null,
    endpointRef: callbackUrl ? endpointRef : null,
  };
}

const providers = new Map([
  ['local', localConfig],
  ['tbs', tbsConfig],
]);

export function readCollectionConfig(env = process.env, { fetchImpl, registry = providers } = {}) {
  const name = env.TOBESEEN_PROVIDER || 'local';
  const enabled = env.TOBESEEN_ENABLED === 'true';
  const disabled = { enabled: false, callbackSecret: null, endpointRef: null };
  if (!enabled && name !== 'local') return disabled;
  const config = registry.get(name)?.(env, { fetchImpl });
  return config ? { ...config, enabled } : disabled;
}
