//! The SNIP-5 id the account answers for `ISocialRecoverable`, computed from the signatures.
//!
//! Method (SNIP-5): `selector!` is `starknet_keccak`, and the id is the XOR over all functions of
//! `name(types)->result`. A struct is written as the tuple of its fields: `ByteArray` is
//! `(Array<bytes31>,felt252,usize)` and `Span<felt252>` is `(@Array<felt252>)`. The first test
//! checks the method on SRC-6, whose id is published.
use kamui::social::component::SOCIAL_COMPONENT_ID;
use openzeppelin_interfaces::account::accounts::ISRC6_ID;
use openzeppelin_interfaces::introspection::{ISRC5Dispatcher, ISRC5DispatcherTrait};
use super::test_sessions::setup;

fn id(selectors: Array<felt252>) -> felt252 {
    let mut id: u256 = 0;
    for s in selectors {
        id = id ^ s.into();
    }
    id.try_into().unwrap()
}

#[test]
fn the_method_gives_the_published_id_of_src6() {
    let src6 = id(
        array![
            selector!(
                "__execute__(Array<(ContractAddress,felt252,Array<felt252>)>)->Array<(@Array<felt252>)>",
            ),
            selector!("__validate__(Array<(ContractAddress,felt252,Array<felt252>)>)->felt252"),
            selector!("is_valid_signature(felt252,Array<felt252>)->felt252"),
        ],
    );
    assert_eq!(src6, ISRC6_ID);
}

#[test]
fn the_account_supports_the_social_interface_under_its_computed_id() {
    let social = id(
        array![
            selector!(
                "prove_jwt((Array<bytes31>,felt252,usize),(Array<bytes31>,felt252,usize),(Array<bytes31>,felt252,usize),(@Array<felt252>),felt252,felt252,felt252)",
            ),
            selector!("recover(felt252,(@Array<felt252>))"), selector!("identity()->felt252"),
            selector!("finalize_override_recovery(felt252,(@Array<felt252>))"),
            selector!("cancel_override_recovery()"),
        ],
    );
    assert_eq!(social, SOCIAL_COMPONENT_ID);
    let account = ISRC5Dispatcher { contract_address: setup().account };
    assert!(account.supports_interface(social));
    // The id of a `prove_jwt` without `pepper`, which earlier classes answer.
    assert!(
        !account
            .supports_interface(0x208f33e072a27c962fa7268bbcedf164f801e76c0272646a0846ec641a81e35),
    );
}
