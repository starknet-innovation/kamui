// The KMS-neutral part of a KMS-held key: the MacClient interface a key holder implements, and
// the deriver and key check built on it. See DESIGN.md, section 13.
//
// KMS computes HMAC-SHA-256 over the same message the in-memory deriver uses, so both give the
// same pepper for the same key bytes. This service only ever sees MAC results.
import { encodeInput, keyCheckFromMac, keyCheckMessage, macToPepper, type PepperDeriver } from './derive';

/** The one operation the service needs from a key holder: HMAC-SHA-256 under the pepper key. */
export interface MacClient {
  generateMac(message: Uint8Array): Promise<Uint8Array>;
}

/** A deriver over any MAC client. */
export function macDeriver(client: MacClient, version: number): PepperDeriver {
  return {
    version,
    async derive(iss, sub) {
      if (!iss || !sub) throw new Error('EMPTY_INPUT');
      return macToPepper(await client.generateMac(encodeInput(iss, sub)));
    },
  };
}

/** The key check value of the key behind a MAC client. One MAC call; reveals nothing about peppers. */
export async function macKeyCheckValue(client: MacClient): Promise<string> {
  return keyCheckFromMac(await client.generateMac(keyCheckMessage()));
}
