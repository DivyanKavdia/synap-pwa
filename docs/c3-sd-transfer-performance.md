# C3+SD original-PCM transfer performance

Scope: Synap Odyssey C3 SD-specific firmware tracks and the media-v4 PWA path. The change transfers original PCM; it does not request ADPCM, delete originals, change the SD clock, retain open files across Bluetooth waits, or enlarge the read cache. Standard C3, S3 and Chakshu release feeds remain outside this deployment.

## Baseline and target

The supplied shell240 / firmware2374 log transferred 5,279,744 bytes in 258.328 seconds: 20,438 bytes/s overall. A 48,000 bytes/s target would transfer that file in about 110 seconds, requiring 2.35 times the measured throughput. The log predates shell241's corrected read-ahead offsets and shell242's guarded extra credit. It is not a measurement of those releases or this change.

## Implemented changes

- Pack up to 480 PCM bytes into each data notification, including across 4 KiB SD cache boundaries. Previously each full cache generated eight 480-byte packets and one 256-byte packet. For a long sequential file, packing reduces data notifications by about 5.2%. It uses the existing buffer and preserves bounded 512-byte filesystem reads, close-before-publish, and timeout quarantine.
- Read the next packet while the previous packet's minimum pacing interval runs. Wait only the remaining interval before notifying. A slow read or notify resets the next interval rather than generating catch-up bursts. Existing receiver-selected pace and credit limits remain in force.
- Use the same packed read for single-packet repairs and window data, so retries reproduce the original offset/length boundaries.
- Shell243 counts missing bytes in the known window range, including the final partial window. Up to two bounded reads repair gaps while retaining later received packets and the established pace. Interior gaps can also be repaired after a lost END notification. Unrecoverable gaps retain the existing recovery path.
- Log repaired packet count and repair time separately from notification wait time.

The native timing test with eight packets, 3 ms simulated reads and 10 ms pacing takes 83 ms instead of the prior SD schedule's 104 ms. That demonstrates removal of redundant waiting, not a measured Bluetooth speedup. SD seek cost, connection scheduling, radio conditions and Bluefy delivery can still dominate.

## Alternatives evaluated

| Approach | Benefit and constraint | Decision |
| --- | --- | --- |
| Current bounded BLE windows | Compatible with the installed PWA; remaining idle time and underfilled notifications can be removed without more heap | Implemented first |
| Continuous stream with selective acknowledgements | Can remove window command/END overhead and keep several notifications queued; needs a new capability, bounded receiver buffer, cancellation and recovery tests | Next BLE protocol experiment if measurements remain below target |
| Persistent SD file handle / larger read cache | Could reduce repeated open/seek cost; changes SD lifetime, recovery and memory assumptions on a device with roughly 50 KiB free heap in the supplied log | Defer until read/seek timing is measured on hardware |
| Wi-Fi bulk upload | Candidate for a substantially faster bulk path; use an explicit handoff, stream bounded buffers, and retain the SD file until receipt verification | Do not automatically reenable the previously removed hotspot path; test separately |
| Native iOS L2CAP channel | Bulk transport and receive credits outside GATT; requires native client work beyond this PWA | Longer-term alternative |
| SD card reader | Bypasses Bluetooth for large archives | Manual fallback |

Espressif's throughput example reports much higher C3 notification throughput with two ESP boards in a shield box, short connection intervals and pipelined notifications. Those figures do not establish an iPhone/Bluefy guarantee. The C3 shares its radio between Wi-Fi and Bluetooth; concurrent use should not be treated as additive bandwidth.

References:
- https://github.com/espressif/esp-idf/blob/master/examples/bluetooth/nimble/throughput_app/README.md
- https://docs.espressif.com/projects/esp-idf/en/stable/esp32c3/api-guides/coexist.html
- https://developer.apple.com/documentation/corebluetooth/cbl2capchannel

## Hardware acceptance

1. Install the C3+SD firmware update and reload shell243. Reuse the same recording, phone and foreground conditions.
2. Compare whole-file `ble-speed-summary.averageBytesPerSecond` and elapsed time, not just one fast window. Confirm `transferEncoding: original`, successful import/verification, and retained SD original.
3. Check window logs: regular full grants should carry `credits * 480` payload bytes, except EOF; repaired gaps should leave `paceMs` and `nextPaceMs` equal and report `repairedPackets`.
4. Compare whole-file bytes (or a SHA-256 digest of exported downloads) against the previous verified PCM download. The existing virtual WAV header for append-only recordings remains unchanged.
5. Watch SD faults, minimum free heap and disconnects. Stop the trial on a new I/O fault; never format or delete to recover a performance test.

No attached C3/iPhone was available for this change. 48 KB/s and any claimed field speed multiplier remain unverified until this acceptance run.
