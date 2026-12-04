import AsyncStorage from '@react-native-async-storage/async-storage';
import { BOOTSTRAP_NEURONS, FIRST_NEURON, SECOND_NEURON, parseBootstrapEndpoint, type InternetAxonPeer } from './internetAxonTransport';
import { createMobileRecoveryDiscovery } from './mobileRecoveryDiscovery';
import { parseIdentityCode } from './identityPresentation';
import { fetchPeerDirectory, verifyPeerDirectory, type VerifiedPeerDirectory } from './publicPeerDirectory';

const key = '@axonic_bootstrap_endpoint_v1';
const extraKey = '@axonic_additional_neuron_v1';
const directoryKey = '@axonic_public_peer_directory_v1';
let manual: InternetAxonPeer | null = null;
let loading: Promise<void> | undefined;
let extra: InternetAxonPeer | null = null;
let catalog: VerifiedPeerDirectory | null = null;
let refreshing: Promise<void> | undefined;
let nextRefresh = 0;
const listeners = new Set<() => void>();

export { parseBootstrapEndpoint };
export { peerDirectoryUrl } from './publicPeerDirectory';

export const manualBootstrapPeer = () => manual;
export const additionalNeuron = () => extra;

function automaticPeers() {
  if (!catalog) return BOOTSTRAP_NEURONS;
  if (catalog.expiresAt > Date.now()) return catalog.peers;
  // During an outage only reuse the built-in routes still present in the last signed list.
  return BOOTSTRAP_NEURONS.filter(peer => catalog?.peers.some(previous =>
    previous.account === peer.account && previous.endpoint === peer.endpoint));
}

export function bootstrapPeers(): (InternetAxonPeer & {preferredBootstrap?: true})[] {
  const peers = automaticPeers().filter(peer => peer.account !== manual?.account)
    .map(peer => extra?.account === peer.account ? extra : peer);
  if (manual) peers.unshift(manual);
  if (extra && !peers.some(peer => peer.account === extra?.account)) peers.push(extra);
  const [preferred, ...rest] = peers;
  return preferred ? [{...preferred, preferredBootstrap:true}, ...rest] : [];
}

export const bootstrapEndpoint = () => bootstrapPeers()[0]?.endpoint ?? '';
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
  return loading ??= Promise.all([AsyncStorage.getItem(key), AsyncStorage.getItem(extraKey),
    AsyncStorage.getItem(directoryKey).catch(() => null)]).then(([value, additional, directory]) => {
    catalog = directory ? verifyPeerDirectory(directory, Date.now()) : null;
    if (value) {
      const legacy = parseBootstrapEndpoint(value);
      // The old Restore default action saved the built-in address as a string.
      if (legacy && legacy !== FIRST_NEURON.endpoint) manual = {...FIRST_NEURON, endpoint:legacy};
      else if (!legacy) {
        try {
          const saved = JSON.parse(value);
          if (typeof saved.account === 'string' && typeof saved.endpoint === 'string') {
            manual = parseManualPeer(saved.endpoint, saved.account);
          }
        } catch { /* Ignore malformed settings. */ }
      }
    }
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

export function refreshBootstrapDirectory() {
  if (refreshing) return refreshing;
  if (Date.now() < nextRefresh) return Promise.resolve();
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), 5000);
  refreshing = loadBootstrapEndpoint().then(async () => {
    const text = await fetchPeerDirectory(control.signal);
    const now = Date.now();
    const next = verifyPeerDirectory(text, now);
    if (!next || next.expiresAt <= now || (catalog && (next.revision < catalog.revision ||
        next.revision === catalog.revision && next.payload !== catalog.payload))) throw Error('Unusable peer directory');
    if (next.payload !== catalog?.payload) {
      await AsyncStorage.setItem(directoryKey, text);
      catalog = next;
      listeners.forEach(listener => listener());
    }
    nextRefresh = Math.min(next.expiresAt, now + 5 * 60_000);
  }).catch(() => { nextRefresh = Date.now() + 30_000; }).finally(() => {
    clearTimeout(timeout);
    refreshing = undefined;
  });
  return refreshing;
}

function parseManualPeer(input: string, identity: string): InternetAxonPeer | null {
  const endpoint = parseBootstrapEndpoint(input);
  const account = identity.trim() ? parseIdentityCode(identity) : FIRST_NEURON.account;
  return endpoint && account ? {account, endpoint} : null;
}

export async function saveBootstrapEndpoint(input: string, identity = '') {
  const next = parseManualPeer(input, identity);
  if (!next) throw Error('Invalid bootstrap peer');
  await loadBootstrapEndpoint();
  await AsyncStorage.setItem(key, JSON.stringify(next));
  manual = next;
  listeners.forEach(listener => listener());
}

export async function restoreAutomaticBootstrap() {
  await loadBootstrapEndpoint();
  await AsyncStorage.removeItem(key);
  manual = null;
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

export async function testBootstrapEndpoint(input: string, identity = '') {
  const peer = parseManualPeer(input, identity);
  if (!peer) throw Error('Invalid bootstrap peer');
  const session = createMobileRecoveryDiscovery(peer);
  try { await session.verifyConnection(); }
  finally { session.stop(); }
}
