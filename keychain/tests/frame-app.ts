// The page of the test app in frame.spec.ts, bundled for the browser by that file: it offers the
// SDK's frame calls to the test.
import { connectWithFrame, executeWithFrame, prepareFrame, signMessageWithFrame } from '../../sdk/src';

Object.assign(window, { kamui: { connectWithFrame, executeWithFrame, prepareFrame, signMessageWithFrame } });
