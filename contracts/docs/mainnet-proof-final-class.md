# The final M1 class on Starknet mainnet

The KamuiAccount and DevAccount classes were redeclared on 10 December 2026 with the fixes from the review of PR #50 (the hashes in `mainnet-proof.md`). This is a second account, of the redeclared DevAccount class, taken through the owner and session phases again; the first account's guardian recovery, still running then, has since been finalized (`mainnet-proof.md`). Same script, same amounts.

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

Account under test: `0x61bb2843377c6ad3c6f7810d1b87ac1dbd47b9eafc1c1c1f680ca481aaae377` (DevAccount: the production owner set, sessions, spending policies, registry and guardians, bootstrapped with a plain key because a KamuiAccount needs a login proof, a pepper service and a mainnet JwkRegistry to get its first owner).

## Transactions

Account writes are the storage entries of the account under test changed by the transaction: from the transaction trace when the provider serves a state diff, otherwise from the state update of the block, which is the same number while no other transaction of this run is in that block (the script checks). A blank cell means neither was available, not zero writes; `refresh-writes` re-measures every row.

| Phase | What | Tx | Account writes | L2 gas | Fee (STRK) |
|---|---|---|---:|---:|---:|
| deploy | deploy Target (a contract to call) | [0xdee116b8...](https://voyager.online/tx/0xdee116b8d117cb502b5918c4bcf202f932beb4f35b2599cab673d7af134b73) | 0 | 1172160 | 0.024069 |
| deploy | deploy DevAccount (production owners, sessions, guardians; plain-key bootstrap) | [0x1c108219...](https://voyager.online/tx/0x1c1082191bf8f3639092a6ab27f43c0e758d9f6561f8f9a36869ea14514de25) | 13 | 7816400 | 0.160500 |
| deploy | fund the account with 1 STRK | [0x6a2b9577...](https://voyager.online/tx/0x6a2b95770e7080b8759818506c0f97b321e0dd37a0fdb791e93dc36a466c289) | 0 | 1769040 | 0.036322 |
| fund | fund the account with 20 STRK (passkey transactions cost about 3 STRK each at today's gas price) | [0x68410a96...](https://voyager.online/tx/0x68410a966321d4c40d538cddd0155e17b124acf577dd2d4e3266aae4b09f86e) | 0 | 1367040 | 0.028123 |
| owners | STARK owner: transfer 0.00001 STRK and ping | [0x6fbd7cca...](https://voyager.online/tx/0x6fbd7cca821437b504a2ab0b4520cc9c9381b6b8b0a17f658cd9d3ad72fb3ab) | 0 | 2066715 | 0.042518 |
| owners | STARK owner adds a passkey owner (slot 1) | [0x725d45d9...](https://voyager.online/tx/0x725d45d94076c07304838fd01860cde1d22221642b9ab4d641a519fd369d850) | 12 | 54869349 | 1.128603 |
| owners | passkey owner: transfer 0.00001 STRK and ping (self-paid) | [0x6c4ba10f...](https://voyager.online/tx/0x6c4ba10f7dffa7a84951b88d80837d73ce7ba658b3566d62f7cf5096be91e15) | 0 | 48408072 | 0.995681 |
| owners | passkey owner: sponsored ping through execute_from_outside_v2 (relayer pays) | [0x4eefdda8...](https://voyager.online/tx/0x4eefdda8fd2d37a161d6014e909b2f352990155d058cd80f4fb6158230c403c) | 1 | 89690960 | 1.844803 |
| owners | passkey owner adds a Starknet wallet co-owner (slot 2, STARK_SNIP12) | [0x2ac5106c...](https://voyager.online/tx/0x2ac5106c11a8cc89d72a1ceea6e0c4ba60201332f38dd5502703adfc8f18900) | 10 | 53487105 | 1.100165 |
| owners | Starknet wallet owner: ping (wallet_signTypedData approval) | [0x4658f2cf...](https://voyager.online/tx/0x4658f2cf06dd5672149dee8b18830f05ee8876e236b686c083bfd2c057d134f) | 0 | 1498103 | 0.030759 |
| owners | passkey owner approves a scoped session (ping on Target, 20 calls, fee cap 1 STRK) | [0x6ba425d9...](https://voyager.online/tx/0x6ba425d9b7d658fc613a0b488894377977bde4ffcf510774fe98b4dd748b977) | 3 | 49425653 | 1.014161 |
| owners | session: first self-paid ping (1 storage write) | [0x54c6dbee...](https://voyager.online/tx/0x54c6dbee2657db9266b1601c041513409e6b914046d5bc88f6a4fdb67dcdbcd) | 1 | 1415468 | 0.029052 |
| owners | session: second self-paid ping (0 storage writes) | [0x2c4ecf5f...](https://voyager.online/tx/0x2c4ecf5f7d0c8c08825f4f3958c925a1c85524d589d1980b6f1f46e2f96f5b) | 0 | 1300248 | 0.026686 |
| owners | session: sponsored ping (relayer pays, 1 storage write: the SNIP-9 nonce) | [0x383e947d...](https://voyager.online/tx/0x383e947d495be0ec33267a1d11160f12d52bd40477f652874b58da764c66523) | 1 | 2219280 | 0.045548 |
