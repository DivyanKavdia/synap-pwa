# Manual transcription — shell244

All device recordings (Chakshu, Odyssey C3, C3+SD and Odyssey S3) use the shared manual processing policy. BLE reception, local chunk persistence and SD imports continue normally. Saving, importing, signing in, reconnecting or reopening the app does not grant permission to transcribe.

In Memories, expand a saved recording and choose **Transcribe**, or select recordings and choose **Transcribe**. This authorizes the selected recording's existing durable jobs, including upload, transcription, summary and memory creation. Retry buttons are also explicit actions. Active/unsealed recordings cannot be authorized.

The shared scheduler blocks jobs without a persisted `manualRequested: true` marker. Existing pending jobs without that marker wait for a click, even if the old automatic-processing setting was enabled. The setting is no longer offered. A user-authorized recording can resume after reload and retry transient failures without another click. Unselected recordings remain blocked. Local-only media remains local-only.

This is a PWA policy change; no firmware update is needed. Work already submitted to a cloud worker before the update is not cancelled by this browser-side policy. Existing transcripts and summaries are retained.

Tests cover automatic wake-ups, all four device labels, selection isolation, persisted authorization, rejection of active recordings and the existing shared processing regression suite.
