// Cairo short strings. starknet.js 11 removed `shortString.encodeShortString` and
// `decodeShortString`; `CairoBytes31` replaces them. Same helpers as sdk/src/utils.ts,
// kept local because these scripts are their own package.
import { CairoBytes31, num, type BigNumberish } from 'starknet';

/** Text as the felt of a Cairo short string: `'VALID'` is `0x56414c4944`. */
export const shortStringFelt = (text: string): string => CairoBytes31.fromText(text).toHexString();

/** A short-string felt back to text (e.g. a chain id to `SN_MAIN`). */
export const shortStringText = (felt: BigNumberish): string => new CairoBytes31(num.toHex(felt)).decodeUtf8();
