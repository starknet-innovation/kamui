// A scrolling feature list with a sticky media panel that swaps as the reader clicks through it.
// Adapted from "Features With Panel" by scrollxui on 21st.dev, restyled with Kamui's tokens.
import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, useState } from 'react';
import { withBase } from 'vitepress';
import { LINKS } from '../links';

type Feature = { title: string; body: string; video: string; poster: string; link: string; linkText: string };

const FEATURES: Feature[] = [
  {
    title: 'Sign in with Google or a passkey. No seed phrase.',
    body: "A player's account is a Starknet smart account owned by a key on their device. Google sign-in creates it in a few minutes, a passkey can replace that key, and there is nothing to install. For now a new player needs a computer, or an Android phone with 8 GB of memory and Chrome, to create an account.",
    video: withBase('/media/t1.mp4'),
    poster: withBase('/media/t1.webp'),
    link: LINKS.owners,
    linkText: 'Owners',
  },
  {
    title: 'Approve once. Then they just play.',
    body: 'Your game asks for a session in plain words: which contracts, which functions, what limits, until when. One approval, then your game signs its own calls with no more prompts.',
    video: withBase('/media/t2.mp4'),
    poster: withBase('/media/t2.webp'),
    link: LINKS.sessions,
    linkText: 'Sessions',
  },
  {
    title: 'Your game pays the gas.',
    body: "Sponsored transactions through Kamui's relayer, or through your own paymaster with the same signed call. Players never need STRK to start playing.",
    video: withBase('/media/t3.mp4'),
    poster: withBase('/media/t3.webp'),
    link: LINKS.sponsorship,
    linkText: 'Sponsorship',
  },
  {
    title: 'Players see and end every session.',
    body: 'The keychain lists every session, what it may call and how much it may spend. One tap ends it. A reviewed preset shows your game in words the player reads, next to the addresses.',
    video: withBase('/media/t4.mp4'),
    poster: withBase('/media/t4.webp'),
    link: LINKS.presets,
    linkText: 'Presets',
  },
  {
    title: 'Lose the phone, keep the account.',
    body: 'Passkeys, Starknet and Ethereum wallets, and guardians can all own the account. A guardian recovery runs with a 7-day window the owner can veto.',
    video: withBase('/media/t5.mp4'),
    poster: withBase('/media/t5.webp'),
    link: LINKS.guardians,
    linkText: 'Guardians',
  },
  {
    title: 'Build it with Dojo in an afternoon.',
    body: 'The reference game ships a world, a client on the SDK and a reviewed preset, followed from an empty machine to mainnet. Copy it, rename the action, ship.',
    video: withBase('/media/t6.mp4'),
    poster: withBase('/media/t6.webp'),
    link: LINKS.games,
    linkText: 'Build a game',
  },
];

// Both panels exist in the markup, one for phones and one for the wide layout, and CSS hides the
// other. A hidden video still downloads and decodes, so only the panel in use mounts a video.
function useWide() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)');
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return wide;
}

function Media({ feature }: { feature: Feature }) {
  return (
    <video
      key={feature.video}
      src={feature.video}
      poster={feature.poster}
      preload="metadata"
      autoPlay
      muted
      loop
      playsInline
      className="h-full w-full object-cover"
    />
  );
}

export default function Features() {
  const [active, setActive] = useState(0);
  const wide = useWide();
  return (
    <section className="relative mx-auto max-w-6xl px-5 py-24 sm:py-32" id="features" aria-label="What Kamui does">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-10 lg:grid-cols-2 lg:items-start lg:gap-16">
        <div>
          <p className="font-mono text-[11px] uppercase tracking-[0.4em] text-accent">What Kamui does for a game</p>
          <h2 className="mt-4 text-4xl font-bold tracking-[-0.03em] sm:text-5xl">The wallet work, done.</h2>
          <p className="mt-4 max-w-[52ch] text-mute">
            Six things every game needs from a wallet, and none of them in your codebase.
          </p>
          <ul className="mt-10 flex flex-col gap-1">
            {FEATURES.map((feature, index) => {
              const isActive = active === index;
              return (
                <motion.li
                  key={feature.title}
                  initial={{ opacity: 0, y: 8 }}
                  whileInView={{ opacity: 1, y: 0 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.35, delay: index * 0.07, ease: 'easeOut' }}
                  onClick={() => setActive(index)}
                  className={`cursor-pointer rounded-[var(--radius-m)] px-4 py-3.5 ring-1 transition-all duration-200 ${isActive ? 'bg-surface ring-line-strong' : 'ring-transparent hover:bg-surface/50'}`}
                >
                  <div className="flex items-start gap-4">
                    <span
                      className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-full font-mono text-xs transition-colors ${isActive ? 'bg-[image:var(--k-gradient)] text-on-accent' : 'bg-surface-2 text-mute'}`}
                    >
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      {/* A button, so the keyboard reaches it; its click bubbles to the row. */}
                      <button
                        type="button"
                        aria-expanded={isActive}
                        className={`cursor-pointer text-left text-[15px] font-semibold transition-colors ${isActive ? 'text-ink' : 'text-mute'}`}
                      >
                        {feature.title}
                      </button>
                      <AnimatePresence initial={false}>
                        {isActive && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{ duration: 0.35, ease: [0.4, 0, 0.2, 1] }}
                            className="overflow-hidden"
                          >
                            <p className="mt-2 text-[15px] leading-relaxed text-mute">{feature.body}</p>
                            <a
                              className="mt-3 inline-block text-sm font-medium text-accent hover:underline"
                              href={feature.link}
                            >
                              {feature.linkText} in the docs
                            </a>
                            {!wide && (
                              <div className="mt-4 aspect-video overflow-hidden rounded-[var(--radius-m)] ring-1 ring-line lg:hidden">
                                <Media feature={feature} />
                              </div>
                            )}
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>
                </motion.li>
              );
            })}
          </ul>
        </div>
        <div className="sticky top-24 hidden lg:block">
          <div className="relative aspect-video w-full overflow-hidden rounded-[var(--radius-l)] bg-surface shadow-card ring-1 ring-line-strong">
            <AnimatePresence mode="wait">
              <motion.div
                key={active}
                initial={{ opacity: 0, y: 12, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -8, scale: 0.98 }}
                transition={{ duration: 0.35, ease: [0.4, 0, 0.2, 1] }}
                className="absolute inset-0"
              >
                {wide && <Media feature={FEATURES[active]!} />}
              </motion.div>
            </AnimatePresence>
          </div>
          <p className="mt-3 text-center font-mono text-[11px] uppercase tracking-[0.25em] text-mute">
            Real keychain screens, recorded against a simulated backend
          </p>
        </div>
      </div>
    </section>
  );
}
