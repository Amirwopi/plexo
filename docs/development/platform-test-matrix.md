# Supported platform test matrix

Plexo packages Windows x64 and Linux x64 only.

| Platform    | TypeScript adapter binding                                                       | Rust HTTP interface binding                                            | Build/runtime evidence                                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Windows x64 | Winsock IPv4/IPv6 interface options; adapter tests passed on this host           | Explicit interface binding currently returns `ERR_BINDING_UNSUPPORTED` | Native `.node` built; lifecycle and local segmented HTTP smoke passed; unpacked Electron package previously verified before the HTTP API was added. Current package build not rerun. |
| Linux x64   | `SO_BINDTODEVICE`; actual capability/namespace outcome is returned to the caller | reqwest interface binding is compiled only on Linux                    | Not built or runtime-tested on a Linux host in this session.                                                                                                                         |

The Rust interface API does not yet satisfy Windows x64 binding parity, and no Rust HTTP download is in the production manager. The Rust local smoke test has no interface selected and is not multi-WAN evidence. No independent internet links or real egress identities were tested.
