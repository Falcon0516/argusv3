/**
 * DEV FIXTURES ONLY — typed port of CONTRACT/event_examples.jsonl.
 * Never import this file from app code (tests / offline rendering only).
 */
import type { AgentFlowEvent } from "@/lib/types";

export const FLOW_EVENT_FIXTURES: AgentFlowEvent[] = [
  {
    "id": "e1",
    "seq": 1,
    "ts": "2026-12-13T10:50:11.100+05:30",
    "camera_id": "cam6",
    "stage": "edge_yolo",
    "action": "edge_result",
    "agent_id": "edge-yolo",
    "latency_ms": 18.2,
    "counts": {
      "person": 2,
      "vehicle": 0
    }
  },
  {
    "id": "e2",
    "seq": 2,
    "ts": "2026-12-13T10:50:11.400+05:30",
    "camera_id": "cam6",
    "stage": "stage1_gate",
    "action": "gate_triggered",
    "trigger": "count_delta",
    "reason": "person count 0 -> 2"
  },
  {
    "id": "e3",
    "seq": 3,
    "ts": "2026-12-13T10:50:11.410+05:30",
    "camera_id": "cam6",
    "stage": "stage1_vlm",
    "action": "router_start",
    "agent_id": "stage1-router",
    "vlm_model": "qwen/qwen3-vl-32b"
  },
  {
    "id": "e4",
    "seq": 4,
    "ts": "2026-12-13T10:50:11.820+05:30",
    "camera_id": "cam6",
    "stage": "stage1_vlm",
    "action": "router_decision",
    "agent_id": "stage1-router",
    "thinking": "Person near perimeter gate holding a dark object; waking weapon and pose agents.",
    "description": "Perimeter gate checkpoint, close-range subject.",
    "picks": [
      "realtime-weapon-detection",
      "pose-anomaly-live"
    ],
    "active_models": [
      "realtime-weapon-detection",
      "pose-anomaly-live"
    ],
    "misses": {},
    "key_index": 5,
    "latency_ms": 284.5,
    "vlm_model": "qwen/qwen3-vl-32b"
  },
  {
    "id": "e5",
    "seq": 5,
    "ts": "2026-12-13T10:50:11.830+05:30",
    "camera_id": "cam6",
    "stage": "hysteresis",
    "action": "merge_active",
    "active_models": [
      "realtime-weapon-detection",
      "pose-anomaly-live"
    ],
    "extra": {
      "added": [
        "realtime-weapon-detection",
        "pose-anomaly-live"
      ],
      "removed": []
    }
  },
  {
    "id": "e6",
    "seq": 6,
    "ts": "2026-12-13T10:50:11.840+05:30",
    "camera_id": "cam6",
    "stage": "pool",
    "action": "spawn_start",
    "model": "realtime-weapon-detection",
    "pool_key": "realtime-weapon-detection@cam6",
    "agent_id": "realtime-weapon-detection"
  },
  {
    "id": "e7",
    "seq": 7,
    "ts": "2026-12-13T10:50:11.842+05:30",
    "camera_id": "cam6",
    "stage": "pool",
    "action": "lru_evicting",
    "model": "realtime-weapon-detection",
    "pool_key": "realtime-weapon-detection@cam6",
    "victim_key": "Crowd_Density_Estimator@cam1",
    "victim_model": "Crowd_Density_Estimator",
    "reason": "pool full (3/3); LRU unpinned victim"
  },
  {
    "id": "e8",
    "seq": 8,
    "ts": "2026-12-13T10:50:11.900+05:30",
    "camera_id": "cam1",
    "stage": "pool",
    "action": "lru_evicted",
    "model": "Crowd_Density_Estimator",
    "pool_key": "Crowd_Density_Estimator@cam1",
    "victim_key": "Crowd_Density_Estimator@cam1",
    "victim_model": "Crowd_Density_Estimator",
    "reason": "lru"
  },
  {
    "id": "e9",
    "seq": 9,
    "ts": "2026-12-13T10:50:12.250+05:30",
    "camera_id": "cam6",
    "stage": "pool",
    "action": "spawn_complete",
    "model": "realtime-weapon-detection",
    "pool_key": "realtime-weapon-detection@cam6",
    "latency_ms": 408.0,
    "pool_snapshot": {
      "max_loaded": 3,
      "loaded_count": 3,
      "spawned_total": 14,
      "evicted_total": 11,
      "slots": [],
      "recent_transitions": []
    }
  },
  {
    "id": "e10",
    "seq": 10,
    "ts": "2026-12-13T10:50:12.255+05:30",
    "camera_id": "cam6",
    "stage": "pool",
    "action": "pinned",
    "model": "realtime-weapon-detection",
    "pool_key": "realtime-weapon-detection@cam6",
    "extra": {
      "lease_s": 5.0
    }
  },
  {
    "id": "e11",
    "seq": 11,
    "ts": "2026-12-13T10:50:12.400+05:30",
    "camera_id": "cam6",
    "stage": "specialist",
    "action": "infer_result",
    "agent_id": "realtime-weapon-detection",
    "model": "realtime-weapon-detection",
    "detections": [
      {
        "label": "Pistol",
        "confidence": 0.82
      }
    ],
    "latency_ms": 41.0
  },
  {
    "id": "e12",
    "seq": 12,
    "ts": "2026-12-13T10:50:12.410+05:30",
    "camera_id": "cam6",
    "stage": "stage2_vlm",
    "action": "verify_start",
    "agent_id": "stage2-verifier",
    "model": "realtime-weapon-detection",
    "key_index": 11
  },
  {
    "id": "e13",
    "seq": 13,
    "ts": "2026-12-13T10:50:12.900+05:30",
    "camera_id": "cam6",
    "stage": "stage2_vlm",
    "action": "verify_result",
    "agent_id": "stage2-verifier",
    "model": "realtime-weapon-detection",
    "confirmed": true,
    "confidence": 0.91,
    "thinking": "Dark object is a handgun held at hip; not a phone or tool.",
    "reason": "handgun visible",
    "key_index": 11,
    "latency_ms": 490.0
  },
  {
    "id": "e14",
    "seq": 14,
    "ts": "2026-12-13T10:50:12.910+05:30",
    "camera_id": "cam6",
    "stage": "event_bus",
    "action": "event_emitted",
    "model": "realtime-weapon-detection",
    "extra": {
      "kind": "threat",
      "severity": "critical",
      "label": "Pistol",
      "event_id": "ev_123"
    }
  },
  {
    "id": "e15",
    "seq": 15,
    "ts": "2026-12-13T10:51:00.000+05:30",
    "camera_id": "cam2",
    "stage": "pool",
    "action": "lease_yielded",
    "model": "Vehicle-Speed-Estimation-System",
    "pool_key": "Vehicle-Speed-Estimation-System@cam2",
    "reason": "another camera waiting for a slot"
  },
  {
    "id": "e16",
    "seq": 16,
    "ts": "2026-12-13T10:51:30.000+05:30",
    "camera_id": null,
    "stage": "pool",
    "action": "idle_reaped",
    "model": "person-tracking-live",
    "pool_key": "person-tracking-live@cam3",
    "reason": "idle > TTL"
  },
  {
    "id": "e17",
    "seq": 17,
    "ts": "2026-12-13T10:52:00.000+05:30",
    "camera_id": null,
    "stage": "live_search",
    "action": "search_parsed",
    "agent_id": "live-search-investigator",
    "thinking": "BOLO: red hatchback, plate partial KA05; last seen heading north.",
    "extra": {
      "investigation_id": "inv_1",
      "target": "vehicle",
      "attrs": {
        "color": "red",
        "type": "hatchback"
      }
    }
  },
  {
    "id": "e18",
    "seq": 18,
    "ts": "2026-12-13T10:52:03.000+05:30",
    "camera_id": "cam4",
    "stage": "live_search",
    "action": "search_check",
    "agent_id": "live-search-investigator",
    "confidence": 0.74,
    "extra": {
      "investigation_id": "inv_1",
      "check": "hsv_prefilter",
      "passed": true
    }
  },
  {
    "id": "e19",
    "seq": 19,
    "ts": "2026-12-13T10:52:05.000+05:30",
    "camera_id": "cam4",
    "stage": "live_search",
    "action": "search_match",
    "agent_id": "live-search-investigator",
    "confidence": 0.88,
    "confirmed": true,
    "thinking": "Colour, body style and partial plate agree with BOLO.",
    "extra": {
      "investigation_id": "inv_1"
    }
  }
];
