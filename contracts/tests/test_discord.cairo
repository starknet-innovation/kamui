use garaga::signatures::rsa::RSA2048PublicKey;
use kamui::jwt::registry::{
    IDiscordKeysDispatcher, IDiscordKeysDispatcherTrait, IDiscordKeysSafeDispatcher,
    IDiscordKeysSafeDispatcherTrait, IJwkRegistryDispatcher, IJwkRegistryDispatcherTrait,
};
use kamui::jwt::types::{JwtPayload, JwtPayloadTrait};
use kamui::social::component::{
    ISocialRecoverableSafeDispatcher, ISocialRecoverableSafeDispatcherTrait, JWK_REGISTRY_ADDRESS,
};
use snforge_std::fs::{FileTrait, read_txt};
use snforge_std::{
    ContractClassTrait, DeclareResultTrait, MessageToL1, MessageToL1SpyAssertionsTrait, declare,
    spy_messages_to_l1, start_cheat_block_timestamp, start_cheat_caller_address,
};
use starknet::{ContractAddress, SyscallResultTrait};

#[test]
#[feature("safe_dispatcher")]
fn discord_prove_jwt() {
    let owner: ContractAddress = 'owner'.try_into().unwrap();
    declare("JwkRegistry")
        .unwrap_syscall()
        .contract_class()
        .deploy_at(@array![owner.into()], JWK_REGISTRY_ADDRESS)
        .unwrap_syscall();

    let registry = IDiscordKeysDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    let mut felts = read_txt(@FileTrait::new("tests/data/discord.txt")).span();
    let header = Serde::<ByteArray>::deserialize(ref felts).unwrap();
    let payload = Serde::<ByteArray>::deserialize(ref felts).unwrap();
    let (low, high) = Serde::<(RSA2048PublicKey, RSA2048PublicKey)>::deserialize(ref felts)
        .unwrap();
    let safe = IDiscordKeysSafeDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    let counters = IJwkRegistryDispatcher { contract_address: JWK_REGISTRY_ADDRESS };
    start_cheat_caller_address(JWK_REGISTRY_ADDRESS, 'other'.try_into().unwrap());
    assert!(safe.set_discord_key("test-kid", low, high).is_err());
    start_cheat_caller_address(JWK_REGISTRY_ADDRESS, owner);
    registry.set_discord_key("test-kid", low, high);
    assert!(safe.set_discord_key("test-kid", low, high).is_err());
    start_cheat_caller_address(JWK_REGISTRY_ADDRESS, 'other'.try_into().unwrap());
    assert!(safe.remove_discord_key("test-kid").is_err());
    start_cheat_caller_address(JWK_REGISTRY_ADDRESS, owner);
    let aud: ByteArray = "1584919464749703261";
    let identity = JwtPayload {
        iss: "https://discord.com", aud: aud.clone(), sub: "sub-1", nonce: 0, exp: 0, iat: 0,
    }
        .identity(7);
    let mut calldata = array![];
    aud.serialize(ref calldata);
    calldata.append(identity);
    let (account, _) = declare("KamuiAccount")
        .unwrap_syscall()
        .contract_class()
        .deploy(@calldata)
        .unwrap_syscall();
    start_cheat_block_timestamp(account, 1500000);
    let wallet = ISocialRecoverableSafeDispatcher { contract_address: account };
    let mut spy = spy_messages_to_l1();
    wallet.prove_jwt(header.clone(), payload.clone(), "test-kid", felts, 0x222, 0x333, 7).unwrap();
    spy
        .assert_sent(
            @array![
                (
                    account,
                    MessageToL1 {
                        to_address: 0.try_into().unwrap(),
                        payload: array![account.into(), identity, 0x222, 0, 0]
                    }
                )
            ],
        );
    // The signed bytes and the device key are independently bound.
    assert!(
        wallet
            .prove_jwt("changed", payload.clone(), "test-kid", felts, 0x222, 0x333, 7)
            .unwrap_err()[0] == @'BAD_SIGNATURE'
    );
    assert!(
        wallet
            .prove_jwt(header.clone(), payload.clone(), "test-kid", felts, 0x223, 0x333, 7)
            .unwrap_err()[0] == @'NONCE_MISMATCH'
    );
    let mut bad = array![];
    bad.append_span(felts.slice(0, 48));
    bad.append(*felts[48] + 1);
    bad.append_span(felts.slice(49, felts.len() - 49));
    assert!(
        wallet
            .prove_jwt(header.clone(), payload.clone(), "test-kid", bad.span(), 0x222, 0x333, 7)
            .is_err()
    );
    assert!(counters.revocation_count() == 0);
    registry.remove_discord_key("test-kid");
    assert!(counters.revocation_count() == 1);
    assert!(wallet.prove_jwt(header, payload, "test-kid", felts, 0x222, 0x333, 7).is_err());
}
