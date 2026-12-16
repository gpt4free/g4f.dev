#!/bin/sh
set -eu
cd "$(dirname "$0")"
rustc --edition=2021 --crate-type=cdylib --target=wasm32-unknown-unknown \
  -C opt-level=3 -C panic=abort -C lto=fat -C codegen-units=1 -C strip=symbols \
  -C link-arg=-zstack-size=65536 -o rank.wasm rank.rs
