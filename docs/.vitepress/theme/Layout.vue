<script setup lang="ts">
import DefaultTheme from 'vitepress/theme';
import { onMounted, ref } from 'vue';
import { useData, withBase } from 'vitepress';
import Landing from './landing/Landing.vue';

const { frontmatter } = useData();
// The landing is a React tree that mounts on the client only, so the built HTML would carry no
// words. This static copy of the hero is in the HTML for crawlers and for the first paint, and
// leaves once the page has mounted.
const mounted = ref(false);
onMounted(() => { mounted.value = true; });
</script>

<template>
  <template v-if="frontmatter.layout === 'landing'">
    <section v-if="!mounted" class="k-landing-static">
      <p class="k-landing-static-eyebrow">Open source embedded wallet for Starknet</p>
      <h1>Sign in with Google. Ship the game.</h1>
      <p>The wallet your players never install. One approval, then your game signs and pays. Open source, with the Starknet Foundation.</p>
      <p><a :href="withBase('/guide/quickstart')">Start building</a> <a :href="withBase('/guide/games')">See how a game does it</a></p>
      <p class="k-landing-static-notice"><strong>Unaudited, early on mainnet.</strong> Kamui runs on Starknet mainnet (since 15 December 2026) and Sepolia. It is not audited, and its APIs may change. Keep only what you can afford to lose on a Kamui account. Sign-in on mainnet is Google only. See <a :href="withBase('/guide/limitations')">Status and limitations</a> and <a :href="withBase('/guide/limitations#what-a-kamui-account-trusts')">what a Kamui account trusts</a>.</p>
    </section>
    <ClientOnly>
      <Landing />
    </ClientOnly>
  </template>
  <DefaultTheme.Layout v-else />
</template>
