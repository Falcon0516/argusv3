# /avatars — Argus agent art (46 optimised assets)

Reference assets only through `src/lib/avatars.ts` constants; never hard-code paths.

| Folder | Count | Contents |
|---|---|---|
| `agents/` | 4 | edge-yolo, stage1-router, stage2-verifier, live-search-investigator |
| `models/` | 18 | one PNG per registry model, named exactly like the model |
| `pool/` | 6 | pool-container, slot-empty/active/evicting/loading/pinned |
| `fx/` | 7 | spawn, evict, alert-ring, confirm/suppress stamps, thought-bubble/dots |
| `nodes/` | 8 | camera, gate, hysteresis, groq-key, eventbus, database, report, ram-chip |
| `bg/` | 3 | arena-bg.jpg, workflow-bg.jpg, argus-eye-watermark.png |

`asset_manifest.json` holds size and `content_bbox_norm` ([x0,y0,x1,y1], 0..1) per file;
`headAnchor` in `avatars.ts` is derived from it.
