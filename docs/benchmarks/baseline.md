# Existing engine baseline

Date: 2026-12-15. Five sequential local HTTP runs are recorded below. This is not a WAN or multi-WAN measurement.

## What is reproducible today

The E2E fixture `e2e/origin.ts` serves deterministic files and records requests; fixtures and tests provide controls for slow responses, dropped connections, invalid ranges, corrupted content, and multiple mocked interface addresses. Relevant suites include `e2e/network.spec.ts`, `liveNetworks.spec.ts`, `windowsBinding.spec.ts`, `streams.spec.ts`, `scheduler.spec.ts`, `hedge.spec.ts`, `chaos.spec.ts`, `sparseFile.spec.ts`, `savedProgress.spec.ts`, `recovery.spec.ts`, `integrity.spec.ts`, `disk.spec.ts`, and `limits.spec.ts`. They are functional regression fixtures, not a hardware performance harness.

## Measurements

| Scenario                                          |                         Throughput / TTFB |          CPU |     Peak RSS | Allocations / GC | Sockets / handles | Disk throughput / latency |    Temp disk | Network bytes / retries |
| ------------------------------------------------- | ----------------------------------------: | -----------: | -----------: | ---------------: | ----------------: | ------------------------: | -----------: | ----------------------: |
| One interface, HTTP                               |                    See local sample below |    See below |    See below |     Not measured |  2 server sockets |    Logical file size only | Not measured |  See local sample below |
| Two or more independent WANs                      |             Not measured; no real-WAN run | Not measured | Not measured |     Not measured |      Not measured |              Not measured | Not measured |            Not measured |
| Unequal-speed / high-latency / per-connection cap |                              Not measured | Not measured | Not measured |     Not measured |      Not measured |              Not measured | Not measured |            Not measured |
| No-range server                                   | Functional tests exist; rate not measured | Not measured | Not measured |     Not measured |      Not measured |              Not measured | Not measured |            Not measured |
| HDD / SSD / large file / concurrent downloads     |                              Not measured | Not measured | Not measured |     Not measured |      Not measured |              Not measured | Not measured |            Not measured |
| Installer / installed size                        |                              Not measured |            — |            — |                — |                 — |                         — |            — |                       — |

## Local sample (existing TypeScript backend)

Command: `pnpm exec playwright test e2e/baseline.spec.ts --workers=1`, followed by three repeats with `--repeat-each=3`. Global setup built the app and native module. Five sequential samples are reported; they do not capture WAN variability.

| Field                                       |                                                                            Observed value |
| ------------------------------------------- | ----------------------------------------------------------------------------------------: |
| OS / architecture                           |                                                                    Windows 10.0.22621 x64 |
| CPU / memory                                |                             Intel Core i7-6700K, 8 logical CPUs, 17,122,299,904 bytes RAM |
| Runtime                                     |                                                            Node 24.13.1, Electron 44.11.5 |
| Destination                                 |                            `C:\Users\Amirwopi\AppData\Local\Temp`; Patriot Spark SATA SSD |
| File / server                               |                    67,108,864 bytes; loopback HTTP Range; 8 MiB/s per response; 2 streams |
| Repetitions                                 |                                                                         5 sequential runs |
| Measured interval                           |             Median 16,867.6 ms (range 14,268.8–18,124.2 ms), including probe and transfer |
| Throughput                                  |                  Median 3,978,573 bytes/s (3.80 MiB/s; range 3,702,717–4,703,195 bytes/s) |
| Electron main-process CPU                   |                                       Median 6.03% of one logical core (range 4.54–7.56%) |
| Electron main-process peak RSS              | Median 170,000,384 bytes (162.1 MiB; range 168,648,704–170,573,824), sampled every 250 ms |
| Logical bytes committed                     |                                                                                67,108,864 |
| Server body bytes                           |                                                   67,111,936, including 3,072 probe bytes |
| Active server sockets                       |                                                                   2 peak; 0 at completion |
| HTTP chunk requests / repeated exact ranges |                                                                                 1,024 / 0 |
| Physical disk write bytes / latency         |                                                                              Not measured |
| Peak in-flight payload buffering            |                                                                 Not exposed; not measured |
| Retry count                                 |     0 repeated exact ranges observed; retries and hedges are not independently classified |

Raw throughput samples (bytes/s): 4,703,195; 3,978,573; 4,594,015; 3,779,643; 3,702,717. These same-host sequential measurements vary noticeably; the median is the reference value.

CPU and RSS cover only Electron's main process, not Chromium's renderer or the local server. The fixture measures server body bytes and logical final-file size, not physical disk counters or buffer occupancy.

## Repeatable measurement protocol

Run old and new backends on the same host, build mode, test file, server process, destination filesystem, and measurement window. Pin the server to a controlled link with fixed latency, bandwidth, and loss; record those settings and interface routes. For multi-WAN cases, use physically/logically independent internet uplinks and record server-observed source IPs per connection. Run each case at least five times, randomize backend order, report median and range, and verify final SHA-256. Capture app process CPU/RSS and socket/handle counts at one-second intervals; record TTFB, completion throughput, bytes served (including retries/hedges), disk write bytes/latency, staging peak, and package/install sizes. Do not count mocked interfaces or loopback as multi-WAN evidence.

No Rust performance comparison exists yet: the native module is a lifecycle probe and does not transfer HTTP data. No performance improvement is claimed.
