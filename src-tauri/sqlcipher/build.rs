// SQLCipher's usual Rust build (`bundled-sqlcipher-vendored-openssl`) compiles
// OpenSSL, which needs Perl on Windows. SQLCipher also supports LibTomCrypt as
// its crypto provider: plain C that `cc` builds anywhere. The file format is
// the same, so workspaces open with any SQLCipher 4 build.

use std::env;

fn main() {
    let dir = sqlcipher_src::source_dir();
    let mut build = cc::Build::new();
    build
        .file(dir.join(sqlcipher_src::SOURCE_FILE))
        .include(dir)
        .include(dir.join(sqlcipher_src::LIBTOMCRYPT_INCLUDE_DIR))
        .define("SQLITE_HAS_CODEC", None)
        .define("SQLCIPHER_CRYPTO_LIBTOMCRYPT", None)
        .define("SQLITE_EXTRA_INIT", "sqlcipher_extra_init")
        .define("SQLITE_EXTRA_SHUTDOWN", "sqlcipher_extra_shutdown")
        // Temporary tables and indices stay in memory, never in temp files.
        .define("SQLITE_TEMP_STORE", "3")
        .define("SQLITE_THREADSAFE", "1")
        .define("SQLITE_OMIT_LOAD_EXTENSION", None)
        .define("SQLITE_DQS", "0")
        .define("SQLITE_DEFAULT_FOREIGN_KEYS", "1")
        // Decryption failures are reported as errors; don't also print them.
        .define("SQLCIPHER_OMIT_LOG", None)
        .define("HAVE_STDINT_H", "1")
        .define("HAVE_USLEEP", "1")
        .define("LTC_SOURCE", None)
        .warnings(false);
    for source in sqlcipher_src::LIBTOMCRYPT_SOURCES {
        build.file(dir.join(source));
    }
    // Only put the library on the search path: libsqlite3-sys emits the link
    // request itself, and linking it twice would duplicate symbols.
    build.cargo_metadata(false).compile("sqlcipher");
    println!(
        "cargo:rustc-link-search=native={}",
        env::var("OUT_DIR").unwrap()
    );
    if env::var("CARGO_CFG_WINDOWS").is_ok() {
        // LibTomCrypt seeds its random generator with CryptGenRandom.
        println!("cargo:rustc-link-lib=advapi32");
    } else if env::var("CARGO_CFG_UNIX").is_ok() {
        println!("cargo:rustc-link-lib=pthread");
        println!("cargo:rustc-link-lib=m");
    }
    println!("cargo:rerun-if-changed=build.rs");
}
