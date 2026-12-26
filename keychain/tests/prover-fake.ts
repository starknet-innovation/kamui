// Network-only test double for expensive browser proving. Never included in app builds.
import type { BrowserContext } from '@playwright/test';
import { identity } from '../../sdk/src/address';
import { PROVERS, proverSetting } from '../server-config';
import { PROVER_PROFILES } from '../src/proving';
import { recoveryMessage, V2_PROGRAM, V2_SEPOLIA_CONFIG } from '../../sdk/src/client-proving';
import { APPLE_ACCOUNT, APPLE_CLAIMS, CLAIMS, DISCORD_ACCOUNT, DISCORD_CLAIMS, FACEBOOK_ACCOUNT, FACEBOOK_CLAIMS, KEYCHAIN, PEPPER, TWITCH_ACCOUNT, TWITCH_CLAIMS, anchorOf, type World } from './fakes';
import { shortStringFelt } from '../../sdk/src/utils';

/** The release the server under test serves, its path, and the header of its proofs. */
export const PROVER = proverSetting(process.env.KEYCHAIN_PROVER);
export const PROVER_PATH = PROVERS[PROVER].assets;
export const PROVER_HEADER = PROVER_PROFILES[PROVER].header;

export async function installProverFake(context: BrowserContext, world: World) {
  await context.addInitScript(() => {
    const validate = WebAssembly.validate.bind(WebAssembly);
    WebAssembly.validate = (b) => {
      const bytes = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      return bytes.length === 13 && bytes[11] === 4 ? true : validate(b);
    };
  });
  await context.route(`${KEYCHAIN}${PROVER_PATH}public-run-controller.mjs`, route => route.fulfill({ contentType: 'text/javascript', body: `
    export class PublicRunController {
      constructor(hooks) { this.hooks = hooks; }
      cancel() { this.cancelled = true; }
      async start(request) {
        const r = await (await fetch('/test-proof', {method:'POST', body:JSON.stringify(request)})).json();
        if (this.cancelled) return;
        // Like the real controller: the execution receipt, with its PIE, is saved first, then the proof's.
        await this.hooks.save({ kind: 'execution', pie: Array.from(new TextEncoder().encode('PK fake pie')) });
        await this.hooks.save(r);
        if (!this.cancelled) this.hooks.onComplete(r);
      }
    }` }));
  await context.route(`${KEYCHAIN}/test-proof`, route => {
    const r = route.request().postDataJSON();
    const key = r.transaction.calldata.at(-3);
    const account = r.transaction.calldata[1];
    const claims = BigInt(account) === BigInt(TWITCH_ACCOUNT) ? TWITCH_CLAIMS : BigInt(account) === BigInt(FACEBOOK_ACCOUNT) ? FACEBOOK_CLAIMS : BigInt(account) === BigInt(DISCORD_ACCOUNT) ? DISCORD_CLAIMS : BigInt(account) === BigInt(APPLE_ACCOUNT) ? APPLE_CLAIMS : CLAIMS;
    const message = recoveryMessage(account, identity(claims, PEPPER), key, '0x' + anchorOf(world, account).toString(16));
    const facts = [V2_PROGRAM, shortStringFelt('VIRTUAL_SNOS0'), '0x1', '0x2', V2_SEPOLIA_CONFIG, '0x1', message];
    return route.fulfill({ json: { kind: 'proof', proof: Array.from(Buffer.from(PROVER_HEADER + '00', 'hex')), output_preimage: ['0x1', '0x8', ...facts] } });
  });
}
