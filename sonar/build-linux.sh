#!/bin/sh
# The Sonar SDK's Linux files (x64) for package.js --linux <folder>: libsonar.so, libsonar.a and sonar-cli.
#   ./build-linux.sh <folder>        (built into CARGO_TARGET_DIR when that's set)
# They need nothing but glibc, the one they're linked with or newer: Ubuntu 20.04's (2.31), whose packages this gets once,
# signature checked by apt, into a folder of their own beside the build (nothing is installed). So it needs Ubuntu to run
# on, and what it makes runs on Ubuntu 20.04, Debian 11, Fedora 32 and anything newer.
set -e
[ -n "$1" ] || { echo "usage: $0 <folder>" >&2; exit 2; }
mkdir -p "$1"
out=$(cd "$1" && pwd)
root=$(cd "$(dirname "$0")" && pwd)
cd "$root"
target=${CARGO_TARGET_DIR:-$root/target}
case "$target" in /*) ;; *) target="$root/$target" ;; esac
target="$target/sonar-sdk"
old="$target/focal"
if [ ! -e "$old/done" ]; then
  mkdir -p "$old/lists/partial" "$old/cache/archives/partial" "$old/root"
  : > "$old/status"
  keys=/usr/share/keyrings/ubuntu-archive-keyring.gpg
  for s in focal focal-updates; do echo "deb [signed-by=$keys arch=amd64] http://archive.ubuntu.com/ubuntu $s main"; done > "$old/sources.list"
  focal() {
    apt-get -q -o Dir::Etc::sourcelist="$old/sources.list" -o Dir::Etc::sourceparts=- -o Dir::State::lists="$old/lists" \
      -o Dir::State::status="$old/status" -o Dir::Cache="$old/cache" -o APT::Sandbox::User=root "$@"
  }
  focal update
  (cd "$old" && focal download libc6 libc6-dev libgcc-s1 && for deb in ./*.deb; do dpkg-deb -x "$deb" root; done)
  # links to /lib/... stay in there, not in this system's own
  for l in "$old"/root/usr/lib/x86_64-linux-gnu/*.so; do
    to=$(readlink "$l" || :)
    case "$to" in /*) ln -sf "$old/root$to" "$l" ;; esac
  done
  : > "$old/done"
fi
us=$(printf '\037')
# (-B: gcc looks beside itself first, where this system's own libc and start files are)
flags="-Clink-arg=--sysroot=$old/root$us-Clink-arg=-B$old/root/usr/lib/x86_64-linux-gnu$us-Clink-arg=-B$old/root/lib/x86_64-linux-gnu"
for name in "$HOME=~" "${CARGO_HOME:-$HOME/.cargo}=cargo" "${RUSTUP_HOME:-$HOME/.rustup}=rustup" "$root=." "$target=target"; do
  flags="$flags$us--remap-path-prefix=$name"
done
for what in "rustc --lib --crate-type staticlib" build; do
  CARGO_TARGET_DIR="$target" CARGO_ENCODED_RUSTFLAGS="$flags" nice -n 10 cargo $what --release --locked -p sonar-sdk --target x86_64-unknown-linux-gnu
done
# (Rust's own library in there comes with its debug info, 5 MB of it)
strip --strip-debug -o "$out/libsonar.a" "$target/x86_64-unknown-linux-gnu/release/libsonar.a"
echo "$out/libsonar.a: $(stat -c %s "$out/libsonar.a") bytes"
for f in libsonar.so sonar-cli; do
  install -m 755 "$target/x86_64-unknown-linux-gnu/release/$f" "$out/$f"
  echo "$out/$f: $(stat -c %s "$out/$f") bytes, glibc $(objdump -T "$out/$f" | grep -o 'GLIBC_2\.[0-9]*' | sort -uV | tail -1 | cut -d_ -f2) or newer, needs $(objdump -p "$out/$f" | awk '/NEEDED/{printf "%s ", $2}')"
done
