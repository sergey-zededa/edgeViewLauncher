//! HTTP client for the local Go backend.
//!
//! All our requests go to `http://localhost:<port>`, so our reqwest has no
//! TLS features of its own. But tauri-plugin-updater shares the same reqwest
//! and builds it with `rustls-no-provider`, which makes *every* `Client`
//! construction panic until a rustls crypto provider is installed — and the
//! updater only installs one when it first checks for updates. Build clients
//! here so the provider (ring, the one the updater uses) is always in place.

use std::sync::Once;

static INSTALL_PROVIDER: Once = Once::new();

pub fn client() -> reqwest::Client {
    INSTALL_PROVIDER.call_once(|| {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            // Err only means another thread installed one first; either way
            // a provider is in place.
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
    });
    reqwest::Client::new()
}

#[cfg(test)]
mod tests {
    #[test]
    fn client_builds_with_a_crypto_provider_installed() {
        let _ = super::client();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
}
