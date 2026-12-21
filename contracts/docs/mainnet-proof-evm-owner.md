# An Ethereum wallet as owner, on Starknet mainnet

The DevAccount class was declared again on 14 December 2026 from `main` (the class of 10 December predates PR #95, which made `EIP191_SECP256K1` a built-in owner kind). This is a third account, of that class: its STARK owner adds an Ethereum key as a co-owner under the built-in kind, the key having signed the acceptance with `personal_sign`, and the Ethereum key then signs a transaction of its own (EIP-191 over the transaction hash, verified through the secp256k1 syscall). This is the M2 evidence for "an EVM wallet as owner"; the wallet a user would connect (MetaMask, Rabby) produces the same signatures. The test transfers are a hundredth of a cent; the account was funded with 6 STRK for its fees, and fees are what the account or the deployer paid.

## Classes

| Class | Hash |
|---|---|
| DevAccount | `0x4c8a11b5d5e98209e94b4f2db0a9457cab862084fc7ea433077a33b3bd15836` |
| Target | `0x3580497313b50346c501b3c172e1e33c4b5cff85cc89c5a3fc11c90ac071a35` |

Account under test: `0x42d1286ef52fbcab04956be385867fd197b313bbc33e570cc875052256fd912` (DevAccount: the production owner set, sessions, spending policies, registry and guardians, bootstrapped with a plain key because a KamuiAccount needs a login proof, a pepper service and a mainnet JwkRegistry to get its first owner).

## Transactions

Account writes are the storage entries of the account under test changed by the transaction: from the transaction trace when the provider serves a state diff, otherwise from the state update of the block, which is the same number while no other transaction of this run is in that block (the script checks). A blank cell means neither was available, not zero writes; `refresh-writes` re-measures every row.

| Phase | What | Tx | Account writes | L2 gas | Fee (STRK) |
|---|---|---|---:|---:|---:|
| declare | declare DevAccount (class 0x4c8a11b5d5e98209e94b4f2db0a9457cab862084fc7ea433077a33b3bd15836) | [0x33db1816...](https://voyager.online/tx/0x33db1816280cc5686dfe28aba240ec58d45a3a07216ed8ee69b1d3b82faa5b6) |  | 2439438720 | 56.557308 |
| deploy | deploy Target (a contract to call) | [0x24ec2cc4...](https://voyager.online/tx/0x24ec2cc4d1bdf674e1cdd220ce1bfdb7dbb1ce44ec305d865f2053142c7f74b) |  | 1172160 | 0.027145 |
| deploy | deploy DevAccount (production owners, sessions, guardians; plain-key bootstrap) | [0x4e2f462f...](https://voyager.online/tx/0x4e2f462f39c55d3364f34938727c368c5f48f7d47bf83e04df5ec0e823e10f8) |  | 6253600 | 0.144821 |
| deploy | fund the account with 1 STRK | [0x5bf22728...](https://voyager.online/tx/0x5bf22728ee0087aaf1cce79bc2ab0436df5561b9776e6eaf94d6444c60d05bf) |  | 1769040 | 0.040958 |
| fund | fund the account with 5 STRK for its fees | [0x5a2da9be...](https://voyager.online/tx/0x5a2da9be82b30f88db80803cea3962c695a9960b4466df442a834b1e0880239) |  | 1367040 | 0.031652 |
| evm-owner | STARK owner adds an Ethereum wallet co-owner (slot 1, EIP191_SECP256K1, 0x34117359db6debf26dc0b1edcbabd33680b038c0) | [0x7093838b...](https://voyager.online/tx/0x7093838b779070c57b5bb5566edace463fd55db9e5caa046b91a8e0c6603d43) | 12 | 25696328 | 0.594766 |
| evm-owner | Ethereum wallet owner: transfer 0.00001 STRK and ping (personal_sign over the transaction hash) | [0x1d5a3322...](https://voyager.online/tx/0x1d5a3322bccfecd84d75a8a088f944785325281a822aec8acae98408be2a02f) | 0 | 19880521 | 0.460103 |
