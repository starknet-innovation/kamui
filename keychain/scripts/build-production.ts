// Produce browser code at image build time, never during a hosted startup.
import { mkdir } from 'node:fs/promises';
const output = `${import.meta.dir}/../dist`;
await mkdir(output, { recursive: true });
// The page, and the Worker for the execution step of the login proof.
for (const name of ['main', 'execution-worker']) {
  const build = await Bun.build({
    entrypoints: [`${import.meta.dir}/../src/${name}.ts`],
    target: 'browser',
    minify: true,
  });
  if (!build.success || build.outputs.length !== 1) throw new Error('KEYCHAIN_BUILD_FAILED');
  await Bun.write(`${output}/${name}.js`, build.outputs[0]!);
}
