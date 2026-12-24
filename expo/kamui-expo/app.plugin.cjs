// Expo config plugin: ["@starknetfoundation/kamui-expo", { "domain": "mygame.example" }]
//
// iOS: the associated domain that lets a browser session return through https. Only
// `webcredentials`, so no link from outside can open the app at the return address.
// Android: a verified App Link for the return address alone.
const RETURN_PATH = '/kamui/return';

module.exports = function withKamui(config, { domain } = {}) {
  if (typeof domain !== 'string' || !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain)) {
    throw new Error('@starknetfoundation/kamui-expo: set "domain" to your host name, such as mygame.example');
  }
  const associated = `webcredentials:${domain}`;
  const domains = config.ios?.associatedDomains ?? [];
  const filters = config.android?.intentFilters ?? [];
  const filter = {
    action: 'VIEW',
    autoVerify: true,
    data: [{ scheme: 'https', host: domain, path: RETURN_PATH }],
    category: ['BROWSABLE', 'DEFAULT'],
  };
  const present = filters.some((other) => JSON.stringify(other) === JSON.stringify(filter));
  return {
    ...config,
    ios: { ...config.ios, associatedDomains: domains.includes(associated) ? domains : [...domains, associated] },
    android: { ...config.android, intentFilters: present ? filters : [...filters, filter] },
  };
};
