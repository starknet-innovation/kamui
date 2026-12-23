pub mod kms_k1_vector;
pub mod secp256k1_fixture;
pub mod snip12_fixture;

#[cfg(feature: 'discord')]
pub mod test_discord;
pub mod test_guardians;
pub mod test_kms_admin;
pub mod test_outside_execution;
pub mod test_recovery;
pub mod test_sessions;
pub mod test_signers;
pub mod test_signers_secp256k1;
pub mod test_spending;
pub mod upstream_test_prove_jwt;
pub mod upstream_test_prover_executor;
pub mod upstream_test_recover;
pub mod webauthn_fixture;
