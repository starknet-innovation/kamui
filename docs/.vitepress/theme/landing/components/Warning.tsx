import { LINKS } from '../links';

// The same notice the repository README and the docs home carry.
export default function Warning() {
  return (
    <section className="relative z-10 mx-auto -mt-6 max-w-6xl px-5" aria-label="Status">
      <div className="rounded-[var(--radius-m)] border border-warn-line bg-warn-bg px-5 py-4 text-[15px] leading-relaxed text-ink backdrop-blur">
        <strong className="text-warn">Unaudited, early on mainnet.</strong> Kamui runs on{' '}
        <strong>Starknet mainnet</strong> (since 15 December 2026) and <strong>Sepolia</strong>. It is{' '}
        <strong>not audited</strong>, and its APIs may change. Keep only what you can afford to lose on a Kamui account.
        Sign-in on mainnet is Google only. See{' '}
        <a className="underline decoration-warn-line underline-offset-4 hover:decoration-warn" href={LINKS.limitations}>
          Status and limitations
        </a>{' '}
        and{' '}
        <a className="underline decoration-warn-line underline-offset-4 hover:decoration-warn" href={LINKS.trust}>
          what a Kamui account trusts
        </a>
        .
      </div>
    </section>
  );
}
