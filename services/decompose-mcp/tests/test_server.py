"""decompose-mcp 单元测试：覆盖异步状态机、单卡串行互斥、Ming 层序翻转与等比校准、MCP 协议契约。"""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from PIL import Image  # noqa: E402

from engines import (  # noqa: E402
    DecomposeEngine,
    EngineCapabilities,
    EngineRegistry,
    EngineRequest,
    EngineResult,
    build_registry_from_env,
    normalize_rgba_layers_for_canvas,
    parse_layer_plan_names,
)
from jobs import JobManager  # noqa: E402


def _make_png_b64(w: int, h: int, rgba: tuple[int, int, int, int]) -> str:
    img = Image.new("RGBA", (w, h), rgba)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class _FakeEngine(DecomposeEngine):
    def __init__(self, engine_id: str, category: str, delay_sec: float = 0.05, fail: bool = False) -> None:
        self.engine_id = engine_id
        self.category = category  # type: ignore[assignment]
        self.delay_sec = delay_sec
        self.fail = fail
        self.max_concurrency = 0
        self._cur = 0
        self._lock = threading.Lock()

    def capabilities(self) -> EngineCapabilities:
        return EngineCapabilities(
            id=self.engine_id,
            name=f"Fake {self.engine_id}",
            category=self.category,
            description="test engine",
            available=True,
            supports_prompt=True,
            supports_layer_plan=True,
            supports_bbox=True,
            resolutions=[512, 1024],
            default_resolution=512,
            max_layers=12,
        )

    def run(self, req: EngineRequest, on_phase=None, cancel_event=None) -> EngineResult:
        with self._lock:
            self._cur += 1
            if self._cur > self.max_concurrency:
                self.max_concurrency = self._cur
        try:
            if on_phase:
                on_phase("stage1")
            deadline = time.time() + self.delay_sec
            while time.time() < deadline:
                if cancel_event is not None and cancel_event.is_set():
                    raise InterruptedError("cancelled in fake engine")
                time.sleep(0.01)
            if self.fail:
                raise RuntimeError("boom")
            if on_phase:
                on_phase("stage2")
            return EngineResult(
                payload={
                    "format": "layers",
                    "canvas": {"width": req.orig_width, "height": req.orig_height},
                    "layers": [
                        {
                            "name": "Background",
                            "left": 0,
                            "top": 0,
                            "pngBase64": _make_png_b64(req.orig_width, req.orig_height, (255, 255, 255, 255)),
                        }
                    ],
                },
                metadata={"engine": self.engine_id},
            )
        finally:
            with self._lock:
                self._cur -= 1


class DecomposeMcpTests(unittest.TestCase):
    def test_layer_order_reversal_and_aspect_alignment(self) -> None:
        # 模拟原图 3:4 (300x400)，而扩散桶 448x576（偏差 >3.7%）
        front = Image.new("RGBA", (448, 576), (0, 0, 0, 0))
        for y in range(20, 60):
            for x in range(10, 50):
                front.putpixel((x, y), (255, 0, 0, 255))
        back = Image.new("RGBA", (448, 576), (0, 0, 255, 255))
        names = parse_layer_plan_names(
            "Decompose this image into 2 layers:\nLayer 1: Front Hair. Red hair.\nLayer 2: Background. Blue bg."
        )
        canvas, layers = normalize_rgba_layers_for_canvas([front, back], 300, 400, names=names, is_front_to_back=True)
        # 应校准回严格等比 3:4：高度 576 -> 宽度 432
        self.assertEqual(canvas, {"width": 432, "height": 576})
        # 层序必须为底到顶：Background 在前，Front Hair 在后
        self.assertEqual([l["name"] for l in layers], ["Background", "Front Hair"])
        self.assertGreater(layers[1]["left"], 0)
        self.assertGreater(layers[1]["top"], 0)

    def test_empty_layers_rejected(self) -> None:
        empty = Image.new("RGBA", (32, 32), (0, 0, 0, 3))
        with self.assertRaises(RuntimeError):
            normalize_rgba_layers_for_canvas([empty], 32, 32)

    def test_mask_only_and_preserve_source_pixels(self) -> None:
        src = Image.new("RGBA", (16, 16), (10, 200, 30, 128))
        model_front = Image.new("RGBA", (16, 16), (255, 0, 0, 255))
        with self.assertRaises(ValueError):
            normalize_rgba_layers_for_canvas(
                [model_front], 16, 16, source_img=src, mask_only=True, preserve_source_pixels=True
            )
        _, layers = normalize_rgba_layers_for_canvas(
            [model_front], 16, 16, source_img=src, mask_only=True, preserve_source_alpha=True
        )
        raw = base64.b64decode(layers[0]["pngBase64"])
        with Image.open(io.BytesIO(raw)) as out_im:
            self.assertEqual(out_im.getpixel((4, 4)), (10, 200, 30, 128))

    def test_job_manager_serializes_and_cancels(self) -> None:
        eng = _FakeEngine("ming-image", "macro_layered", delay_sec=0.08)
        jm = JobManager()
        req = EngineRequest(image_bytes=b"img", orig_width=32, orig_height=32)
        j1 = jm.submit(eng, req)
        j2 = jm.submit(eng, req)
        j3 = jm.submit(eng, req)
        jm.cancel(j3["job_id"])

        for _ in range(100):
            s1 = jm.get_status(j1["job_id"])
            s2 = jm.get_status(j2["job_id"])
            if s1["status"] == "done" and s2["status"] == "done":
                break
            time.sleep(0.02)

        self.assertEqual(jm.get_status(j1["job_id"])["status"], "done")
        self.assertEqual(jm.get_status(j2["job_id"])["status"], "done")
        self.assertEqual(jm.get_status(j3["job_id"])["status"], "cancelled")
        self.assertEqual(eng.max_concurrency, 1)
        res = jm.get_result(j1["job_id"])
        self.assertEqual(res.payload["format"], "layers")

    def test_job_manager_error_propagates(self) -> None:
        eng = _FakeEngine("ming-image", "macro_layered", delay_sec=0.02, fail=True)
        jm = JobManager()
        req = EngineRequest(image_bytes=b"img", orig_width=32, orig_height=32)
        with self.assertRaises(RuntimeError):
            jm.run_sync(eng, req)

    def test_registry_rejects_removed_seethrough_engine(self) -> None:
        with mock.patch.dict(os.environ, {"DECOMPOSE_ENGINES": "see-through"}, clear=False):
            with self.assertRaises(ValueError):
                build_registry_from_env()

    def test_mcp_protocol_endpoints_if_starlette_installed(self) -> None:
        try:
            from starlette.testclient import TestClient  # noqa: PLC0415
            from server import create_app  # noqa: PLC0415
        except ModuleNotFoundError:
            self.skipTest("本地 Python 未安装 starlette/httpx，跳过 HTTP 集成断言")

        reg = EngineRegistry([_FakeEngine("ming-image", "macro_layered", 0.03)])
        app = create_app(registry=reg, job_manager=JobManager(), auth_token="")
        client = TestClient(app)
        h = client.get("/health").json()
        self.assertEqual(h["status"], "ok")
        self.assertEqual(len(h["engines"]), 1)

        init_resp = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(init_resp.status_code, 200)
        self.assertTrue(init_resp.headers.get("mcp-session-id"))

        tools = client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}).json()["result"]["tools"]
        names = {t["name"] for t in tools}
        self.assertTrue({"decompose_capabilities", "decompose_submit", "decompose_status", "decompose_result", "decompose_cancel", "decompose_layers"} <= names)

        img_b64 = _make_png_b64(32, 32, (200, 100, 50, 255))
        sub = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "decompose_submit", "arguments": {"imageBase64": img_b64, "engine": "ming-image"}},
            },
        ).json()["result"]["structuredContent"]
        jid = sub["job_id"]
        for _ in range(100):
            st = client.post(
                "/mcp",
                json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "decompose_status", "arguments": {"job_id": jid}}},
            ).json()["result"]["structuredContent"]
            if st["status"] == "done":
                break
            time.sleep(0.02)
        self.assertEqual(st["status"], "done")

        out = client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "decompose_result", "arguments": {"job_id": jid}}},
        ).json()["result"]["structuredContent"]
        self.assertEqual(out["format"], "layers")
        self.assertEqual(out["canvas"], {"width": 32, "height": 32})

        bad = client.post(
            "/mcp",
            json={
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {"name": "decompose_submit", "arguments": {"imageBase64": img_b64, "engine": "no-such-engine"}},
            },
        ).json()["result"]
        self.assertTrue(bad["isError"])
        self.assertIn("no-such-engine", json.dumps(bad, ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
