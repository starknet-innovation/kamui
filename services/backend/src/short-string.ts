// Cairo short strings. starknet.js 11 removed `shortString.encodeShortString`;
// `CairoBytes31.fromText` replaces it. Kept here rather than imported from
// sdk/src, because the service images are built from services/backend alone.
import { CairoBytes31 } from 'starknet';

/** Text as the felt of a Cairo short string: `'VALID'` is `0x56414c4944`. */
export const shortStringFelt = (text: string): string => CairoBytes31.fromText(text).toHexString();
