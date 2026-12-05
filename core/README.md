# Linux Core with local document leases

The Powr mobile session adapter needs the `doc_flock_v1` feature from this
patch. It applies to Herdr Core v0.1.23 at
`d21484342a1431b018f41e753b328ad049983649`. The upstream source carries the
[Apache License 2.0](LICENSE-APACHE).

On Linux with Git, Rust 1.95.0 and Zig 0.16.0 on PATH, run these commands from
the relay repository root. They build and test a separate checkout. The printed
path is the executable to use with the selected Core instance.

```sh
set -eu
patch_dir=$(cd core && pwd)
build_dir=$(mktemp -d)
git clone --depth 1 --branch v0.1.23 https://github.com/herdrdev/herdr-core.git "$build_dir/herdr-core"
cd "$build_dir/herdr-core"
test "$(git rev-parse HEAD)" = d21484342a1431b018f41e753b328ad049983649
git submodule update --init --depth 1 vendor/ghostty
git apply --check "$patch_dir/doc-flock-v1.patch"
git apply "$patch_dir/doc-flock-v1.patch"
cargo test --locked --test docs
cargo build --locked --release -p herdr-core
printf '%s\n' "$PWD/target/release/herdr-core"
```

## Local protocol

When Core starts with its Unix socket in a same-user, private directory, the
plain local `hello` response includes `doc_flock_v1` in `result.features`.
The adapter opens a private regular file beside that socket by appending
`.doc-<document-name>.lock` to the full socket path. It takes a shared Linux
`flock` before reading the version and holds it through the operation that
uses that version. Core takes an exclusive lock through every write to that
document. Closing a descriptor releases its lock. Keep the lock file in place.

An exclusive lock still busy after five seconds makes the write return
`unavailable`. The caller may retry. Writes to other document names can
proceed. A successful `doc.set` always advances the persisted version, even
when its target value matches an earlier version. Readers must recheck the
feature and the version against the live Core they intend to use.
