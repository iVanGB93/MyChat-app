import {hexToBytes, utf8ToBytes} from '@noble/hashes/utils.js';
import {validAccountId, verifyPublicSignature} from './identityProtocol';
import {parseBootstrapEndpoint, type InternetAxonPeer} from './internetAxonTransport';

export const peerDirectoryUrl = 'https://axonic.qbared.com/api/network/v1/peers/';
// The operator's Ed25519 public key. It is never supplied by the HTTP response.
const directoryPublicKey = 'afa1fa360a1c32af02f0125d3d71704f960a052c01c014c3106ed345bd326f46';
const maxBytes = 64 * 1024;
const maxAgeSeconds = 7 * 24 * 60 * 60;
const capabilities = new Set(['message-relay', 'media-relay', 'push']);

export type VerifiedPeerDirectory = {
  revision: number;
  expiresAt: number;
  payload: string;
  peers: InternetAxonPeer[];
};

function publicEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || parseBootstrapEndpoint(endpoint) !== endpoint) return false;
  const labels = endpoint.slice('wss://'.length, -'/v2/axon'.length).split('.');
  const last = labels[labels.length - 1];
  if (/^[a-z]+$/.test(last)) {
    return labels.length > 1 && !['local','localhost','internal','test','invalid'].includes(last);
  }
  const [a,b,c] = labels.map(Number);
  return labels.length === 4 && a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2))) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113);
}

/** Verify the exact signed bytes. Retain expired revisions as the rollback floor. */
export function verifyPeerDirectory(text: string, now: number, publicKey = directoryPublicKey): VerifiedPeerDirectory | null {
  if (text.length > maxBytes || utf8ToBytes(text).length > maxBytes) return null;
  try {
    const {payload, signature} = JSON.parse(text);
    if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[0-9a-f]{128}$/.test(signature) ||
        !verifyPublicSignature(hexToBytes(signature), utf8ToBytes(payload), hexToBytes(publicKey), {zip215:false})) return null;
    const {schema, revision, issuedAt, expiresAt, peers} = JSON.parse(payload);
    if (schema !== 'axonic-peer-directory-v1' || !Number.isSafeInteger(revision) || revision < 1 ||
        !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt <= 0 ||
        issuedAt > Math.floor(now / 1000) || expiresAt <= issuedAt || expiresAt - issuedAt > maxAgeSeconds ||
        !Array.isArray(peers) || peers.length > 100) return null;

    const accounts = new Set<string>();
    const routes: InternetAxonPeer[] = [];
    for (const peer of peers) {
      if (!peer || !validAccountId(peer.account) || accounts.has(peer.account) ||
          !publicEndpoint(peer.endpoint) ||
          typeof peer.name !== 'string' || !peer.name.trim() || peer.name.length > 80 ||
          !Array.isArray(peer.capabilities) || !peer.capabilities.every((value: string) => capabilities.has(value)) ||
          new Set(peer.capabilities).size !== peer.capabilities.length) return null;
      accounts.add(peer.account);
      routes.push({account:peer.account, endpoint:peer.endpoint});
    }
    return {payload, revision, expiresAt:expiresAt * 1000, peers:routes};
  } catch { return null; }
}

export async function fetchPeerDirectory(signal: AbortSignal) {
  const response = await fetch(peerDirectoryUrl, {signal, headers:{Accept:'application/json'}});
  if (!response.ok || response.url && response.url !== peerDirectoryUrl ||
      Number(response.headers.get('content-length')) > maxBytes) throw Error('Peer directory unavailable');
  return response.text();
}
