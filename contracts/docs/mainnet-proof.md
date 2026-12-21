# Milestone 1 on Starknet mainnet

Every transaction below is on Starknet mainnet, sent by `scripts/mainnet-proof.ts` with amounts of a hundredth of a cent or less. Fees are what the account under test or the relayer paid. The account below is of the DevAccount class declared on 1 December; the class redeclared on 10 December with the review fixes is exercised by a second account in `mainnet-proof-final-class.md`.

## Classes

| Class | Hash |
|---|---|
| JwkRegistry | `0x49d0fdd509c9d813dd904b42a9225782c87e3cc2c361c8e85a14526e18d5506` |
| JwkRegistryAddress | `0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237` |
| StarkVerifier | `0x465100beb51ced9b80df4cb25b3a23daeaa2e216c842e69cae5aa5dd6f74f1` |
| WebAuthnP256Verifier | `0x40e71e4c847683ac7cc83c4d102b1406f323d1556db5bf2a2c84bb0d03b192b` |
| StarkSnip12Verifier | `0x24c6fbe6587a7bfef536884fe85df4f0b7fc58f2eb2bf163ca817820034d624` |
| DevAccount | `0x12c59107b7a3e42524a0c034a5d500a28c31bcdc512c1d8b3dfb76ecb20f649` |
| KamuiAccount | `0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0` |
| Target | `0x3580497313b50346c501b3c172e1e33c4b5cff85cc89c5a3fc11c90ac071a35` |
| Secp256k1Verifier | `0x4dd2895c35c1b83a7188cabe5be4cdce21e0a4a4d9c8803ca4de0092585b2bf` |
| EIP191Secp256k1Verifier | `0x74cd43934f9bf7380ee7ad40a2693fe48926fd06c4f94cb3f810d7ac9556c04` |
| EIP712Secp256k1Verifier | `0x16ae58f08ddcdac9e49e822ec2c3d6ceb5f132fafd0809567ead2624a9d6ab2` |
| P256Verifier | `0x6c6bb169fcc0e3aef61ac7ee4d983c926eb075860cac4f21c4aaa0940864e6e` |
| Ed25519Verifier | `0x79417bddb5f7d5b2ed5b3e7edfd3ce8e6b301fa3ef0933d7e8211248224fdd1` |
| JwtES256AppleVerifier | `0x4f73cf7b0e095542d4fa3ba9bd1358faa2662eb6df8232bca190101c8f6c755` |
| JwtES256AppleSubVerifier | `0x5b902f45bfea4d6811afdbbf2762d3172899a35295d58535054a6f82a9f19d4` |
| KmsK1Admin | `0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0` |

Account under test: `0x5dfd1daa10b20cd7a50b1d321b435451e7685abf95f0fc668418c265f72f787` (DevAccount: the production owner set, sessions, spending policies, registry and guardians, bootstrapped with a plain key because a KamuiAccount needs a login proof, a pepper service and a mainnet JwkRegistry to get its first owner).

## Transactions

Account writes are the storage entries of the account under test changed by the transaction: from the transaction trace when the provider serves a state diff, otherwise from the state update of the block, which is the same number while no other transaction of this run is in that block (the script checks). A blank cell means neither was available, not zero writes; `refresh-writes` re-measures every row.

| Phase | What | Tx | Account writes | L2 gas | Fee (STRK) |
|---|---|---|---:|---:|---:|
| registry | declare JwkRegistry (class 0x49d0fdd509c9d813dd904b42a9225782c87e3cc2c361c8e85a14526e18d5506) | [0x1e7948db...](https://voyager.online/tx/0x1e7948db66851a99968c1ff2859bfbf869b7a1508c80e0931b1644544b16cb8) |  | 914665600 | 33.114005 |
| registry | deploy JwkRegistry at 0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237 (owner: the deployer; not initialized) | [0x57f66feb...](https://voyager.online/tx/0x57f66febbfb9097cf490833a91ebf67bae945f77d037e2c7e65a48699c3c19f) |  | 2839600 | 0.086382 |
| declare | declare StarkVerifier (class 0x465100beb51ced9b80df4cb25b3a23daeaa2e216c842e69cae5aa5dd6f74f1) | [0x517b8261...](https://voyager.online/tx/0x517b8261777f86d563d970f29a7e73cfb92d30f97206b5d3f21a83f9de16de5) |  | 76851840 | 2.336574 |
| declare | declare WebAuthnP256Verifier (class 0x40e71e4c847683ac7cc83c4d102b1406f323d1556db5bf2a2c84bb0d03b192b) | [0x12ee04b4...](https://voyager.online/tx/0x12ee04b4ed68bd9e78dcf438f8e31936c7a7457fd0f166cf84d23555925173) |  | 628069760 | 19.095462 |
| declare | declare StarkSnip12Verifier (class 0x24c6fbe6587a7bfef536884fe85df4f0b7fc58f2eb2bf163ca817820034d624) | [0x7dfd73ea...](https://voyager.online/tx/0x7dfd73ea87beeec2b8d441527d0c6811891e230010ab75a185d1d5799843035) |  | 107342720 | 3.263600 |
| declare | declare DevAccount (class 0x4060536105847336e0393ef03970993048a9a16b858bbbe24bffbb0fcad95c1) | [0x3740660d...](https://voyager.online/tx/0x3740660db4aa4dfb02ba5a62f505e017448859194026809e203681f442a9771) |  | 2664976000 | 81.024297 |
| declare | declare KamuiAccount (class 0xfb13343f87c1046ee600e76c346736fdae63b23ed3645b1d0c5208312b3eb9) | [0x7b814543...](https://voyager.online/tx/0x7b81454308f38249c56f7df5151ff0d362e34fc400bba2ee16f50ff9569d9db) |  | 4159278720 | 126.772418 |
| declare | declare Target (class 0x3580497313b50346c501b3c172e1e33c4b5cff85cc89c5a3fc11c90ac071a35) | [0xce9dc546...](https://voyager.online/tx/0xce9dc546907fb887c6485c0be354e65b9177c5f011ee71005023c78d35fc50) |  | 56766080 | 1.733875 |
| deploy | deploy Target (a contract to call) | [0x50cf5de1...](https://voyager.online/tx/0x50cf5de11f8e1370a071b2610faa57aeb1ab3094ca5a0c818f6a1a001586446) | 0 | 1172160 | 0.035824 |
| deploy | deploy DevAccount (production owners, sessions, guardians; plain-key bootstrap) | [0x71e29912...](https://voyager.online/tx/0x71e2991225dbee9649f2f6273d70304ba31d19fa9e157ceb90e68f3688f37f4) | 13 | 7816400 | 0.238884 |
| deploy | fund the account with 1 STRK | [0x380cff1c...](https://voyager.online/tx/0x380cff1c537bd08c8460a0a3b7987c62c861391c3fe4766bc9df9d6a62b71ba) | 0 | 1769040 | 0.054055 |
| owners | STARK owner: transfer 0.00001 STRK and ping | [0x3d1aa051...](https://voyager.online/tx/0x3d1aa051e4893f4351139b947323f9d927e18870562164ffd877c91bd931404) | 0 | 2066715 | 0.063159 |
| guardians-propose | propose guardian 1 (a STARK key, weight 1), 48h timelock | [0x488cc681...](https://voyager.online/tx/0x488cc6818d2fb014c2952923da3bf36f60bcd24f0d57fc15b43d9879d6190c7) | 7 | 5833197 | 0.178245 |
| guardians-propose | propose guardian 2 (the passkey, weight 1), 48h timelock | [0x5d43899e...](https://voyager.online/tx/0x5d43899e70f1609954e91232325a5dfa141fd17d0a31c1c8cc131ac6f84bb45) | 7 | 5817902 | 0.177775 |
| fund | fund the account with 20 STRK (passkey transactions cost about 3 STRK each at today's gas price) | [0x7cd81943...](https://voyager.online/tx/0x7cd8194319a272cf3c2ae12b9fdf715f7fc2de5d5b7de8ecfbf394799c2568d) | 0 | 1367040 | 0.041780 |
| owners | STARK owner: transfer 0.00001 STRK and ping | [0x2435150c...](https://voyager.online/tx/0x2435150ceb28181e17e403b5cad0934edd6a9d190b33482e2203a2def847a31) | 0 | 1664715 | 0.050885 |
| owners | STARK owner adds a passkey owner (slot 1) | [0x4a4d8ab8...](https://voyager.online/tx/0x4a4d8ab85494e7c5d51a6db78ab41b9e52d359897330cfdd3686184139be3f5) | 11 | 53422346 | 1.632082 |
| owners | passkey owner: transfer 0.00001 STRK and ping (self-paid) | [0x3a3e331a...](https://voyager.online/tx/0x3a3e331a3463aabf0a3d5dc289d5409d39556cdd8f96af92d52662621ba8662) | 0 | 48408072 | 1.478826 |
| owners | passkey owner: sponsored ping through execute_from_outside_v2 (relayer pays) | [0xe7e12fe1...](https://voyager.online/tx/0xe7e12fe1861480d469ef13ce682941fe11e157b7e79b2aca3de529362ebf7) | 1 | 89690960 | 2.739967 |
| owners | passkey owner adds a Starknet wallet co-owner (slot 2, STARK_SNIP12) | [0x2918ae8e...](https://voyager.online/tx/0x2918ae8e80bb1be432bb42b97ce13ccd06b6a7c1b0ff1825ea505cf732c0f4d) | 9 | 52448703 | 1.602317 |
| owners | Starknet wallet owner: ping (wallet_signTypedData approval) | [0x481f5b83...](https://voyager.online/tx/0x481f5b8311e95c46546ded261e9b436343eb3ac08b96571131f8cbee661a253) | 0 | 1498103 | 0.045790 |
| owners | passkey owner approves a scoped session (ping on Target, 20 calls, fee cap 1 STRK) | [0x34769e99...](https://voyager.online/tx/0x34769e994eb169eac1f8822dd511477b649bea477e2964bf002112e55d656f4) | 3 | 49425653 | 2.366217 |
| owners | session: first self-paid ping (1 storage write) | [0x142a11bd...](https://voyager.online/tx/0x142a11bdf98f5e72f015390807c8719a248321f8caf152f4fa04b353ab35a7b) | 1 | 1415468 | 0.043271 |
| sessions-rest | session: second self-paid ping (0 storage writes) | [0x3ccd12d8...](https://voyager.online/tx/0x3ccd12d893170751476f13d1431ac4fef26f8719d52744ad3e1b77ea15de402) | 0 | 1300248 | 0.039745 |
| sessions-rest | session: sponsored ping (relayer pays, 1 storage write: the SNIP-9 nonce) | [0x7e502b2f...](https://voyager.online/tx/0x7e502b2fcb6aa0c6a65447d546b5233cb369ec52a6d91ed949e7612342f5dc6) | 1 | 2219280 | 0.067836 |
| wallet-session | Starknet wallet co-owner approves a scoped session (wallet_signTypedData approval of the self-call) | [0x6416f976...](https://voyager.online/tx/0x6416f9762faac6d9c3fbcba894e00bde8b1ff9f01380daf394777bcfe595009) | 3 | 3156964 | 0.096481 |
| guardians-execute | execute: guardian 1 added | [0x3e05fa6a...](https://voyager.online/tx/0x3e05fa6acf492ba34453bf1c4bbd0cc045dd42ef58d5a127b1d9079a1f2bf3b) | 11 | 8078240 | 0.180128 |
| guardians-execute | execute: guardian 2 added (threshold becomes 1, set by the first guardian) | [0x69c898f3...](https://voyager.online/tx/0x69c898f3b2cb8d570bc9d98a2d00520bda7d8814a76ff17517cba87c27b846f) | 13 | 8718240 | 0.194425 |
| guardians-execute | propose threshold 2 of 2, 48h timelock | [0x699fdc01...](https://voyager.online/tx/0x699fdc01765ca46459c5a411e635e86ac79b075d787ce4d6aa1a0162562e0ac) | 7 | 5153173 | 0.114911 |
| recovery-start | recovery-start: two guardians approve a recovery onto a new device key (7-day delay) | [0x2c20d864...](https://voyager.online/tx/0x2c20d8649afc3e8548e7656561d075cfaad4e50666963fdde6b0e34281076e6) | 8 | 93085440 | 2.069133 |
| recovery-cancel | the owner cancels the pending recovery at once (veto) | [0x20e64e40...](https://voyager.online/tx/0x20e64e40499bffc17f574e65f11d69e307f68955d86b0189eb67efbbc4d8c26) | 7 | 1745165 | 0.045604 |
| recovery-restart | recovery-restart: two guardians approve a recovery onto a new device key (7-day delay) | [0x4eb2a9c5...](https://voyager.online/tx/0x4eb2a9c5b968b6641fcfb1e67a9740a45c4e984fc5e71690383aa45a4a1d42f) | 8 | 92281440 | 2.085692 |
| threshold-execute | execute: threshold 2 of 2 | [0x430dfa92...](https://voyager.online/tx/0x430dfa92f8fe5586b04f60c4a1f3ac6a0e8a8f091b2339edb43f8e252b3183c) | 11 | 4024400 | 0.053000 |
| recovery-restart | recovery-restart: two guardians approve a recovery onto a new device key (7-day delay) | [0x171bcec1...](https://voyager.online/tx/0x171bcec1d79fdfb5d5fdacb1e721b2bb47a99bdaf0cf53ccea9edc016d82595) | 8 | 92281440 | 1.654590 |
| declare-verifiers | declare Secp256k1Verifier (class 0x4dd2895c35c1b83a7188cabe5be4cdce21e0a4a4d9c8803ca4de0092585b2bf) | [0x23d0dac6...](https://voyager.online/tx/0x23d0dac614c274e427f08ab54894c5385270748c1faac7dd30d9c8be7ef75b1) |  | 175166080 | 3.130689 |
| declare-verifiers | declare EIP191Secp256k1Verifier (class 0x74cd43934f9bf7380ee7ad40a2693fe48926fd06c4f94cb3f810d7ac9556c04) | [0x1a429219...](https://voyager.online/tx/0x1a4292191a93bace4eabba1ddff645aef30ebb815187432c3830fe084b61ad3) |  | 406852480 | 7.271530 |
| declare-verifiers | declare EIP712Secp256k1Verifier (class 0x16ae58f08ddcdac9e49e822ec2c3d6ceb5f132fafd0809567ead2624a9d6ab2) | [0x493be92d...](https://voyager.online/tx/0x493be92d575249cb56f759793c3d18026c19ea681cd103dcecab5ff2e0e9c4) |  | 448344960 | 7.982052 |
| declare-verifiers | declare P256Verifier (class 0x6c6bb169fcc0e3aef61ac7ee4d983c926eb075860cac4f21c4aaa0940864e6e) | [0x47648958...](https://voyager.online/tx/0x47648958215b9058a7d6774832b9922981160287b329c2751398af26ad27f89) |  | 162005120 | 2.884245 |
| declare-verifiers | declare Ed25519Verifier (class 0x79417bddb5f7d5b2ed5b3e7edfd3ce8e6b301fa3ef0933d7e8211248224fdd1) | [0x6b7d18e0...](https://voyager.online/tx/0x6b7d18e0e790dfd5d628e2b1a91dfb54c3baab3cb15e696d199c14354b769a1) |  | 1438736000 | 25.665551 |
| declare-verifiers | declare JwtES256AppleVerifier (class 0x4f73cf7b0e095542d4fa3ba9bd1358faa2662eb6df8232bca190101c8f6c755) | [0x71d444ce...](https://voyager.online/tx/0x71d444cea98a5cb449b9a4a25cbf80730c478a5fe6677a5f075c3bc5f014367) |  | 1166321280 | 20.853906 |
| declare-verifiers | declare JwtES256AppleSubVerifier (class 0x5b902f45bfea4d6811afdbbf2762d3172899a35295d58535054a6f82a9f19d4) | [0x7aa43956...](https://voyager.online/tx/0x7aa4395603cb7928c7a0c8a44480d3cf72136ebd7f2a250593702427ba6d635) |  | 1224624000 | 21.911597 |
| declare-verifiers | declare KmsK1Admin (class 0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0) | [0x53b3e0e6...](https://voyager.online/tx/0x53b3e0e68be900a292efbe4b9112e6919704f46ccced0ea7eaee9ef9eb924c6) |  | 229866880 | 4.112906 |
| declare | declare DevAccount (class 0x12c59107b7a3e42524a0c034a5d500a28c31bcdc512c1d8b3dfb76ecb20f649) | [0x193e1eff...](https://voyager.online/tx/0x193e1eff828ce3e9d0b320f8236026b6504b06985fd5b49f95ce1b5a8ce7eca) |  | 2732350080 | 56.157490 |
| declare | declare KamuiAccount (class 0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0) | [0x45040f4a...](https://voyager.online/tx/0x45040f4ae6017df37cda8dfc23304c1e986b222668ca2060013987c67c277fa) |  | 4226570880 | 87.007844 |
| recovery-finalize | anyone finalizes after 7 days: the new device key is an owner, every session is revoked | [0x12ecb445...](https://voyager.online/tx/0x12ecb4450914c5b0b5801b4fadf178f487d08c08c3debc408bd0f1bef63f240) | 15 | 5298000 | 0.105725 |
| recovery-finalize | the recovered key signs a transaction | [0x4bb2bde9...](https://voyager.online/tx/0x4bb2bde9754db3ba43d358f11f141a4e853bb5ea0ec02f72e12257a557d28bd) | 0 | 1252810 | 0.024999 |
