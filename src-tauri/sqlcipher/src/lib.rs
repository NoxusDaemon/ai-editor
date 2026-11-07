//! Compiles SQLCipher (with LibTomCrypt for its crypto) into a static library
//! named `sqlcipher`. `libsqlite3-sys`, built with its `sqlcipher` feature,
//! asks the linker for a library of that name; this crate's build script puts
//! it on the linker's search path. Nothing to call from Rust: depend on it.
