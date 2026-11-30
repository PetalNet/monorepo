# Multi-stage build for the Point home-server.
# Build context must be the repo root so all Cargo workspace members resolve.
# cargo-chef caches dependencies from a recipe of the workspace manifests, so a
# source change in another member no longer rebuilds Point's dependencies.
FROM rust:1.100-bookworm@sha256:ade39a710ef85f3506cffcfec3e8a24ba090badef1dff2fb798f71d878833fea AS chef
# --locked builds cargo-chef from its published Cargo.lock.
RUN cargo install cargo-chef --version 0.1.78 --locked
WORKDIR /build
# Install the pinned toolchain once, for both the planner and the build.
COPY rust-toolchain.toml ./
RUN rustup toolchain install

FROM chef AS planner
COPY Cargo.toml Cargo.lock ./
# Cargo loads every workspace member, even when building only Point.
COPY apps/manager/ apps/manager/
COPY apps/dispatcher/ apps/dispatcher/
COPY apps/box-agent/ apps/box-agent/
COPY apps/control-plane/ apps/control-plane/
COPY apps/courier/crates/ apps/courier/crates/
COPY apps/point/core/ apps/point/core/
COPY apps/point/server/ apps/point/server/
RUN cargo chef prepare --recipe-path recipe.json
# The recipe masks local crate versions, which would not match Cargo.lock, so the
# build stage also takes every member's real manifest.
RUN mkdir /manifests && find . -name Cargo.toml -exec cp --parents {} /manifests/ \;

FROM chef AS build
COPY --from=planner /build/recipe.json recipe.json
# Cooking leaves a skeleton of every member, which keeps the workspace loadable.
RUN cargo chef cook --release --locked -p point-server --recipe-path recipe.json
COPY --from=planner /manifests/ ./
COPY Cargo.lock ./
COPY apps/point/core/ apps/point/core/
COPY apps/point/server/ apps/point/server/
RUN cargo build --release --locked -p point-server --bin point-server

FROM debian:bookworm-slim@sha256:99c0b25c46d0214d5a2091092e7908907dcaecd6a962cde0ac700acee222b6f3
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/target/release/point-server /usr/local/bin/point-server
EXPOSE 8330
ENTRYPOINT ["point-server"]
