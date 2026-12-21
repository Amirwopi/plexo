# Rust engine comparison

Status: no comparison measurement. A Rust HTTP API now exists and passed a local 2 MiB segmented correctness smoke, but the benchmark workload has not been run against it.

| Metric                        |                                                Existing engine |                Rust engine | Difference |
| ----------------------------- | -------------------------------------------------------------: | -------------------------: | ---------: |
| Throughput, 64 MiB loopback   |       Median 3,978,573 B/s; peak sample 4,703,195 B/s (5 runs) |               Not measured |          — |
| Time to first byte            |                                                   Not measured |              Not available |          — |
| CPU / peak RSS                | 6.03% of one core / 170,000,384 B main-process median peak RSS |               Not measured |          — |
| Disk writes / latency         |                                                   Not measured |               Not measured |          — |
| Temporary disk peak           |                                                   Not measured |               Not measured |          — |
| Total bytes including retries | 67,111,936 server body bytes; 0 repeated exact ranges observed |               Not measured |          — |
| Active sockets / handles      |                        2 server sockets peak / handles unknown |               Not measured |          — |
| Installed size                |                  868,752,058 unpacked file bytes (Windows x64) |               Not measured |          — |
| Native module artifact        |                             778,752 B Rust HTTP-capable module | No before/after comparison |          — |

Use the protocol in `baseline.md` across all 14 requested scenarios. Record OS, hardware, runtime and crate versions, link shaping, file hash/size, repetitions, median, spread, and correctness result for every row. Multi-WAN rows require real independent links and server-observed egress identities. HDD, SSD/NVMe, constrained-memory, and cross-platform packaging results must be separately identified.
