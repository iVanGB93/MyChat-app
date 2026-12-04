import AsyncStorage from '@react-native-async-storage/async-storage';
import { FIRST_NEURON, SECOND_NEURON, parseBootstrapEndpoint, type InternetAxonPeer } from './internetAxonTransport';
import { createMobileRecoveryDiscovery } from './mobileRecoveryDiscovery';
import { parseIdentityCode } from './identityPresentation';

const key = '@axonic_bootstrap_endpoint_v1';
const extraKey = '@axonic_additional_neuron_v1';
export const defaultBootstrapEndpoint = FIRST_NEURON.endpoint;
let endpoint: string = defaultBootstrapEndpoint;
let loading: Promise<void> | undefined;
let extra: InternetAxonPeer | null = null;
const listeners = new Set<() => void>();

export { parseBootstrapEndpoint };

export const bootstrapEndpoint = () => endpoint;
export const additionalNeuron = () => extra;
export const bootstrapPeers = () => [{ ...FIRST_NEURON, endpoint, preferredBootstrap: true }, SECOND_NEURON, ...(extra ? [extra] : [])];
export function subscribeBootstrapChanges(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function parseAdditionalNeuron(identity: string, address: string, trust: string): InternetAxonPeer | null {
  const account = parseIdentityCode(identity);
  const host = address.trim();
  const endpoint = parseBootstrapEndpoint(host.includes('://') ? host : `wss://${host}/v2/axon`);
  const certificate = trust.trim();
  if (!account || account === FIRST_NEURON.account || account === SECOND_NEURON.account || !endpoint) return null;
  if (certificate && (certificate.length > 4096 || !/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(certificate))) return null;
  return {account, endpoint, ...(certificate ? {certificate} : {})};
}

export function loadBootstrapEndpoint() {
  return loading ??= Promise.all([AsyncStorage.getItem(key), AsyncStorage.getItem(extraKey)]).then(([value, additional]) => {
    endpoint = (value && parseBootstrapEndpoint(value)) || defaultBootstrapEndpoint;
    if (additional) {
      try {
        const saved = JSON.parse(additional);
        if (typeof saved.account === 'string' && typeof saved.endpoint === 'string' &&
          (saved.certificate === undefined || typeof saved.certificate === 'string')) {
          extra = parseAdditionalNeuron(saved.account, saved.endpoint, saved.certificate ?? '');
        }
      } catch { /* Invalid saved configuration is ignored. */ }
    }
  }).catch(error => { loading = undefined; throw error; });
}

export async function saveBootstrapEndpoint(input: string) {
  const next = parseBootstrapEndpoint(input);
  if (!next) throw Error('Invalid bootstrap endpoint');
  await loadBootstrapEndpoint();
  await AsyncStorage.setItem(key, next);
  endpoint = next;
  listeners.forEach(listener => listener());
}

export async function saveAdditionalNeuron(identity: string, address: string, trust: string) {
  const next = parseAdditionalNeuron(identity, address, trust);
  if (!next) throw Error('Invalid neuron configuration');
  await loadBootstrapEndpoint();
  const session = createMobileRecoveryDiscovery(next);
  try { await session.verifyConnection(); }
  finally { session.stop(); }
  await AsyncStorage.setItem(extraKey, JSON.stringify(next));
  extra = next;
  listeners.forEach(listener => listener());
}

export async function removeAdditionalNeuron() {
  await loadBootstrapEndpoint();
  await AsyncStorage.removeItem(extraKey);
  extra = null;
  listeners.forEach(listener => listener());
}

export async function testBootstrapEndpoint(input: string) {
  const endpoint = parseBootstrapEndpoint(input);
  if (!endpoint) throw Error('Invalid bootstrap endpoint');
  const session = createMobileRecoveryDiscovery({ ...FIRST_NEURON, endpoint });
  try { await session.verifyConnection(); }
  finally { session.stop(); }
}
