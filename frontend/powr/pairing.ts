import { base64UrlDecode } from '../src/lib/base64url';
import {
  isAuthenticationIdentifier, isAuthenticationSecret, isAuthenticationVersion,
  type DeviceEnrollmentResult, type RelayDeviceAuthentication,
} from '../src/lib/device-auth';

const storageKey = 'herdr.powr.mobile.device.v1';
const endpoint = /^wss:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com\/ws$/u;

export interface Pairing {
  url: string;
  auth: RelayDeviceAuthentication;
  deviceId?: string;
}

function trustedEndpoint(value: unknown): value is string {
  return typeof value === 'string' && endpoint.test(value) && new URL(value).href === value;
}

export function parseInvitation(hash: string): Pairing {
  if (!hash.startsWith('#pair=') || hash.length > 2048) throw Error('invalid invitation');
  const bytes = base64UrlDecode(hash.slice(6));
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (value?.v !== 1 || !trustedEndpoint(value.url) ||
      !isAuthenticationIdentifier(value.id) || !isAuthenticationSecret(value.secret)) {
    throw Error('invalid invitation');
  }
  return { url: value.url, auth: { kind: 'invitation', id: value.id, version: 1, secret: value.secret } };
}

export function readCredential(storage: Storage): Pairing | null {
  return decodeCredential(storage.getItem(storageKey));
}

export function decodeCredential(raw: string | null): Pairing | null {
  if (!raw) return null;
  const item = JSON.parse(raw);
  if (!trustedEndpoint(item?.url) || !isAuthenticationIdentifier(item.deviceId) ||
      !isAuthenticationIdentifier(item.id) || !isAuthenticationVersion(item.version) ||
      !isAuthenticationSecret(item.secret)) throw Error('invalid credential');
  return {
    url: item.url, deviceId: item.deviceId,
    auth: { kind: 'credential', id: item.id, version: item.version, secret: item.secret },
  };
}

export function completeEnrollment(link: Pairing, result: DeviceEnrollmentResult) {
  if (link.auth.kind === 'credential' && (link.deviceId !== result.deviceId ||
      link.auth.id !== result.credentialId || link.auth.version !== result.credentialVersion)) {
    throw Error('device changed');
  }
  const secret = link.auth.kind === 'invitation' ? result.credentialSecret : link.auth.secret;
  if (!isAuthenticationSecret(secret)) throw Error('credential missing');
  const { credentialId: id, credentialVersion: version, deviceId } = result;
  const encoded = JSON.stringify({ url: link.url, deviceId, id, version, secret });
  const pair: Pairing = { url: link.url, deviceId, auth: { kind: 'credential', id, version, secret } };
  return { pair, encoded };
}

export function authenticate(storage: Storage, link: Pairing, result: DeviceEnrollmentResult): Pairing {
  const { pair, encoded } = completeEnrollment(link, result);
  if (link.auth.kind === 'invitation') storage.setItem(storageKey, encoded);
  return pair;
}
