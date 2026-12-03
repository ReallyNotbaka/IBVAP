// Unit tests for frontend audio guard + API abort/error normalization regressions.
// Runs without a browser or backend via `npm run test:unit`.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

import { isAudioMuted, setAudioMuted, playTacticalAlert } from "../src/lib/audio.ts";
import { testCamera, uploadFootage, finalizeUpload, acknowledgeEvents, fetchPlateSightings } from "../src/lib/api.ts";

const TOKEN_KEY = "__IBVAP_API_TOKEN__";
const realWindow = globalThis.window;
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realWindow === undefined) {
    delete globalThis.window;
  } else {
    globalThis.window = realWindow;
  }
  delete globalThis[TOKEN_KEY];
});

describe("audio tactical alerts", () => {
  it("tolerates throwing localStorage in sandboxed contexts", () => {
    globalThis.window = {
      localStorage: {
        getItem() {
          throw new Error("SecurityError");
        },
        setItem() {
          throw new Error("SecurityError");
        },
      },
    };
    assert.equal(isAudioMuted(), false);
    assert.doesNotThrow(() => setAudioMuted(true));
  });

  it("resumes suspended AudioContext and schedules RED tier as critical sawtooth siren", async () => {
    const createdOscTypes = [];
    let resumed = false;

    class MockAudioContext {
      state = "suspended";
      currentTime = 0;
      destination = {};
      async resume() {
        resumed = true;
        this.state = "running";
      }
      createOscillator() {
        const osc = {
          type: "sine",
          frequency: { setValueAtTime() {} },
          connect() {},
          start() {
            createdOscTypes.push(osc.type);
          },
          stop() {},
        };
        return osc;
      }
      createGain() {
        return {
          gain: {
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
          },
          connect() {},
        };
      }
    }

    globalThis.window = {
      AudioContext: MockAudioContext,
      localStorage: {
        getItem: () => "false",
        setItem() {},
      },
    };

    playTacticalAlert("RED");
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(resumed, true);
    assert.deepEqual(createdOscTypes, ["sawtooth"]);
  });
});

describe("api AbortSignal and error normalization", () => {
  it("forwards AbortSignal to testCamera, uploadFootage, and finalizeUpload", async () => {
    globalThis[TOKEN_KEY] = "tok";
    const signals = [];

    globalThis.fetch = async (_url, init) => {
      signals.push(init?.signal);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: "ok",
          safe_message: "ok",
          stages: [],
          upload_id: "u1",
          filename: "clip.mp4",
          size: 3,
          sha256: "abc",
          status: "promoted",
          path: "data/uploads/clip.mp4",
        }),
      };
    };

    const ctrl = new AbortController();
    await testCamera({ endpoint: "http://192.168.1.10:8080/video", signal: ctrl.signal });
    await uploadFootage(new File(["abc"], "clip.mp4", { type: "video/mp4" }), ctrl.signal);
    await finalizeUpload("u1", ctrl.signal);

    assert.equal(signals.length, 3);
    for (const s of signals) {
      assert.equal(s, ctrl.signal);
    }
  });

  it("extracts readable FastAPI detail errors from 409 finalize conflicts", async () => {
    globalThis[TOKEN_KEY] = "tok";
    globalThis.fetch = async () => ({
      ok: false,
      status: 409,
      json: async () => ({ detail: "Upload must be finalized before analysis" }),
    });

    await assert.rejects(
      finalizeUpload("u-pending"),
      /Upload must be finalized before analysis/,
    );
  });

  it("sends X-API-Token and JSON body for acknowledgeEvents", async () => {
    globalThis[TOKEN_KEY] = "ack-tok";
    let capturedUrl = "";
    let capturedInit = null;
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "acknowledged", acknowledged_ids: ["e-1", "e-2"], count: 2 }),
      };
    };

    const res = await acknowledgeEvents(["e-1", "e-2"], { actor: "sentry-alpha", note: "verified" });
    assert.equal(res.count, 2);
    assert.ok(capturedUrl.endsWith("/api/v1/events/acknowledge"));
    assert.equal(capturedInit.method, "POST");
    assert.equal(capturedInit.headers["X-API-Token"], "ack-tok");
    assert.deepEqual(JSON.parse(capturedInit.body), {
      event_ids: ["e-1", "e-2"],
      actor: "sentry-alpha",
      note: "verified",
    });
  });

  it("queries ANPR plate sightings endpoint with plate and camera filters", async () => {
    let capturedUrl = "";
    globalThis.fetch = async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: "s-1",
              camera_id: "cam-gate",
              plate_text: "DL01AB1234",
              confidence: 0.94,
              vehicle_class: "car",
              timestamp: 1700000000,
              sight_count: 3,
            },
          ],
          total: 1,
          limit: 50,
          offset: 0,
        }),
      };
    };

    const items = await fetchPlateSightings({ plate: "DL01", camera_id: "cam-gate", limit: 50 });
    assert.equal(items.length, 1);
    assert.equal(items[0].plate_text, "DL01AB1234");
    assert.ok(capturedUrl.includes("/api/v1/anpr/sightings?"));
    assert.ok(capturedUrl.includes("plate=DL01"));
    assert.ok(capturedUrl.includes("camera_id=cam-gate"));
  });
});
