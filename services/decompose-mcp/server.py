"""统一异步拆图 Streamable HTTP MCP 网关。

对外暴露标准 MCP 2025-03-26 JSON-RPC 2.0 端点（POST /mcp）及毫秒级健康探针（GET /health, GET /capabilities），
以分类引擎注册表 + 单卡互斥 JobManager 屏蔽 Ming-Image 低显存与 Colab BF16 差异。
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from engines import EngineRegistry, EngineRequest, build_registry_from_env, decode_strict_image_b64
from jobs import JobManager

MCP_PROTOCOL_VERSION = "2025-03-26"
SERVER_NAME = "decompose-mcp"
SERVER_VERSION = "1.0.0"

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger(SERVER_NAME)


def _read_gpu_stats() -> dict[str, Any]:
    """轻量采集 nvidia-smi 显存与利用率，绝不引入 torch 避免主网关占用显存上下文。"""
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free,memory.used,utilization.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=2.0,
            stderr=subprocess.DEVNULL,
        ).strip()
    except Exception:
        return {"available": False}
    if not out:
        return {"available": False}
    first = out.splitlines()[0].split(",")
    if len(first) < 5:
        return {"available": False}
    return {
        "available": True,
        "name": first[0].strip(),
        "memoryTotalMb": int(float(first[1].strip())),
        "memoryFreeMb": int(float(first[2].strip())),
        "memoryUsedMb": int(float(first[3].strip())),
        "utilizationPct": int(float(first[4].strip())),
    }


def _tool_schemas(registry: EngineRegistry) -> list[dict[str, Any]]:
    engine_ids = registry.ids()
    submit_props: dict[str, Any] = {
        "imageBase64": {"type": "string", "description": "PNG/JPG/WebP 原图 Base64 或 data URL"},
        "mimeType": {"type": "string", "description": "可选 MIME 类型"},
        "width": {"type": "integer", "description": "可选原图宽度"},
        "height": {"type": "integer", "description": "可选原图高度"},
        "engine": {"type": "string", "description": f"目标拆图引擎（可选: {', '.join(engine_ids)}）"},
        "prompt": {"type": "string", "description": "可选自然语言 Layer Plan 或 BBox 规范"},
        "options": {"type": "object", "description": "引擎级选项（resolution/num_layers/dit_quant/preset/seed 等）"},
    }
    return [
        {
            "name": "decompose_capabilities",
            "description": "查询当前 GPU 状态与全部已分类拆图引擎能力声明。",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "decompose_submit",
            "description": "提交异步拆图任务并立即返回 job_id（规避长连接与 Cloudflare 100s 超时）。",
            "inputSchema": {"type": "object", "required": ["imageBase64"], "properties": submit_props},
        },
        {
            "name": "decompose_status",
            "description": "查询异步拆图任务状态、阶段与耗时。",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {"job_id": {"type": "string"}},
            },
        },
        {
            "name": "decompose_result",
            "description": "拉取已完成异步任务的标准拆层载荷（layers 或 psd）。",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {"job_id": {"type": "string"}},
            },
        },
        {
            "name": "decompose_cancel",
            "description": "取消排队中或正在运行的异步拆图任务（立即终止 GPU 子进程）。",
            "inputSchema": {
                "type": "object",
                "required": ["job_id"],
                "properties": {"job_id": {"type": "string"}},
            },
        },
        {
            "name": "decompose_layers",
            "description": "向后兼容同步拆图入口：阻塞等待单卡互斥队列完成并返回 layers 或 psd。",
            "inputSchema": {"type": "object", "required": ["imageBase64"], "properties": submit_props},
        },
    ]


def _rpc_result(req_id: Any, result: dict[str, Any], headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "result": result}, headers=headers)


def _rpc_error(req_id: Any, code: int, message: str, status: int = 200) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}, status_code=status)


def _tool_text(payload: dict[str, Any], is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "structuredContent": payload,
        "isError": is_error,
    }


def _build_request(args: dict[str, Any]) -> tuple[str | None, EngineRequest]:
    img_bytes, orig_w, orig_h = decode_strict_image_b64(args.get("imageBase64"))
    engine_id = args.get("engine")
    if engine_id is not None and not isinstance(engine_id, str):
        raise ValueError("参数 engine 必须为字符串")
    prompt = args.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        raise ValueError("参数 prompt 必须为字符串")
    options = args.get("options") or {}
    if not isinstance(options, dict):
        raise ValueError("参数 options 必须为 JSON 对象")
    return engine_id, EngineRequest(
        image_bytes=img_bytes,
        orig_width=orig_w,
        orig_height=orig_h,
        prompt=prompt,
        options=options,
    )


def create_app(
    registry: EngineRegistry | None = None,
    job_manager: JobManager | None = None,
    auth_token: str | None = None,
) -> Starlette:
    """工厂函数：允许生产启动与单元测试注入 FakeEngineRegistry，无隐式全局状态污染。"""
    reg = registry or build_registry_from_env()
    work_dir_str = os.environ.get("DECOMPOSE_WORK_DIR", "").strip()
    work_dir = Path(work_dir_str).expanduser() if work_dir_str else None
    jobs = job_manager or JobManager(work_dir=work_dir)
    expected_token = (auth_token if auth_token is not None else os.environ.get("DECOMPOSE_MCP_TOKEN", "")).strip()
    sessions: set[str] = set()

    def _authorized(request: Request) -> bool:
        if not expected_token:
            return True
        header = request.headers.get("authorization", "")
        return header == f"Bearer {expected_token}"

    def _capabilities_payload() -> dict[str, Any]:
        return {
            "service": SERVER_NAME,
            "version": SERVER_VERSION,
            "supportsAsync": True,
            "defaultEngine": reg.default_engine_id,
            "gpu": _read_gpu_stats(),
            "engines": reg.list_capabilities(),
        }

    async def health(_request: Request) -> JSONResponse:
        snap = jobs.snapshot()
        return JSONResponse(
            {
                "status": "ok",
                "service": SERVER_NAME,
                "version": SERVER_VERSION,
                "supportsAsync": True,
                "defaultEngine": reg.default_engine_id,
                **snap,
                "gpu": _read_gpu_stats(),
                "engines": reg.list_capabilities(),
            }
        )

    async def capabilities(request: Request) -> JSONResponse:
        if not _authorized(request):
            return JSONResponse({"error": "Unauthorized"}, status_code=401)
        return JSONResponse(_capabilities_payload())

    def _handle_tool_call(tool_name: str, args: dict[str, Any]) -> dict[str, Any]:
        if tool_name == "decompose_capabilities":
            return _tool_text(_capabilities_payload())

        if tool_name == "decompose_submit":
            engine_id, req = _build_request(args)
            engine = reg.resolve(engine_id)
            caps = engine.capabilities()
            if not caps.available:
                raise RuntimeError(caps.error or f"引擎 {engine.engine_id} 当前不可用")
            status = jobs.submit(engine, req)
            return _tool_text(status)

        if tool_name == "decompose_status":
            job_id = str(args.get("job_id") or "").strip()
            if not job_id:
                raise ValueError("缺少必填参数 job_id")
            return _tool_text(jobs.get_status(job_id))

        if tool_name == "decompose_result":
            job_id = str(args.get("job_id") or "").strip()
            if not job_id:
                raise ValueError("缺少必填参数 job_id")
            res = jobs.get_result(job_id)
            return _tool_text(res.payload)

        if tool_name == "decompose_cancel":
            job_id = str(args.get("job_id") or "").strip()
            if not job_id:
                raise ValueError("缺少必填参数 job_id")
            return _tool_text(jobs.cancel(job_id))

        if tool_name == "decompose_layers":
            engine_id, req = _build_request(args)
            engine = reg.resolve(engine_id)
            caps = engine.capabilities()
            if not caps.available:
                raise RuntimeError(caps.error or f"引擎 {engine.engine_id} 当前不可用")
            res = jobs.run_sync(engine, req)
            return _tool_text(res.payload)

        raise KeyError(f"未知 MCP 工具: {tool_name}")

    async def mcp_endpoint(request: Request) -> Response:
        if not _authorized(request):
            return JSONResponse({"error": "Unauthorized"}, status_code=401)
        try:
            body = await request.json()
        except Exception:
            return _rpc_error(None, -32700, "JSON 解析失败", status=400)
        if not isinstance(body, dict):
            return _rpc_error(None, -32600, "JSON-RPC 请求必须是对象", status=400)

        method = body.get("method")
        req_id = body.get("id")
        params = body.get("params") or {}

        if method == "notifications/initialized":
            return Response(status_code=202)
        if method == "initialize":
            sid = uuid.uuid4().hex
            sessions.add(sid)
            result = {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            }
            return _rpc_result(req_id, result, headers={"Mcp-Session-Id": sid})
        if method == "tools/list":
            return _rpc_result(req_id, {"tools": _tool_schemas(reg)})
        if method == "tools/call":
            if not isinstance(params, dict):
                return _rpc_error(req_id, -32602, "params 必须是对象")
            tool_name = str(params.get("name") or "").strip()
            raw_args = params.get("arguments") or {}
            if not isinstance(raw_args, dict):
                return _rpc_error(req_id, -32602, "arguments 必须是对象")
            try:
                tool_res = _handle_tool_call(tool_name, raw_args)
                return _rpc_result(req_id, tool_res)
            except KeyError as exc:
                return _rpc_result(req_id, _tool_text({"error": str(exc)}, is_error=True))
            except (ValueError, RuntimeError, InterruptedError) as exc:
                log.warning("MCP 工具执行异常 tool=%s err=%s", tool_name, exc)
                return _rpc_result(req_id, _tool_text({"error": str(exc)}, is_error=True))
            except Exception as exc:  # noqa: BLE001
                log.exception("MCP 工具未预期异常 tool=%s", tool_name)
                return _rpc_result(req_id, _tool_text({"error": f"{type(exc).__name__}: {exc}"}, is_error=True))

        return _rpc_error(req_id, -32601, f"不支持的 MCP 方法: {method}")

    return Starlette(
        routes=[
            Route("/health", health, methods=["GET"]),
            Route("/capabilities", capabilities, methods=["GET"]),
            Route("/mcp", mcp_endpoint, methods=["POST"]),
        ]
    )


app = create_app()
